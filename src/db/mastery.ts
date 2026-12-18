// 掌握状态：用户口径的「我记住它了吗」。
// 和复习排期分表存放、互不覆盖——这里不读也不写 nextReview/difficulty/stability，
// 复习那边也不因为「已掌握」而改排期；两边只在评分那一刻交换一次事件。
import { db, newMasteryRow, normalizeMasteryStatus, type Mastery, type MasteryStatus } from './index';
import { Rating, type FsrsGrade } from './fsrs';

export type { Mastery, MasteryStatus };

// 掌握状态只有一套名字：筛选、角标、按钮文案全从这两张表取，别处不再写第二份字面量。
export const MASTERY_STATUS_LABEL: Record<MasteryStatus, string> = {
  learning: '未标记',
  mastered: '已掌握',
  needs_reinforcement: '需巩固',
};

export const MASTERY_ACTION_LABEL: Record<MasteryStatus, string> = {
  learning: '标记已掌握',
  mastered: '取消掌握标记',
  needs_reinforcement: '重新标记已掌握',
};

export function masteryActionLabel(status: MasteryStatus): string {
  return MASTERY_ACTION_LABEL[status];
}

export async function getMastery(wordId: number): Promise<Mastery | undefined> {
  return await db.masteries.get(wordId);
}

/** 一次读全表：词库页既要筛选又要显示角标，逐词查会打出几千次请求。 */
export async function loadMasteries(): Promise<Map<number, Mastery>> {
  const rows = await db.masteries.toArray();
  return new Map(rows.map(row => [row.wordId, row]));
}

/** 缺行就是没标过，等价于 learning，不为此写数据。 */
export function masteryStatusOf(rows: Map<number, Mastery>, wordId: number): MasteryStatus {
  return rows.get(wordId)?.status ?? 'learning';
}

export async function masteryStatus(wordId: number): Promise<MasteryStatus> {
  const row = await getMastery(wordId);
  return row?.status ?? 'learning';
}

export async function markMastered(wordId: number, now = Date.now()): Promise<void> {
  const existing = await getMastery(wordId);
  // markedAt 取第一次入档的时刻，降级再升回来不算「重新标记」。
  await db.masteries.put(newMasteryRow(wordId, 'mastered', now, existing?.markedAt));
}

/** 取消掌握 = 整行删掉，回到 learning。留一行 learning 只会让档案里混进没标过的词。 */
export async function clearMastery(wordId: number): Promise<void> {
  await db.masteries.delete(wordId);
}

/**
 * 单向切换：没标过 → 已掌握，需巩固 → 已掌握，已掌握 → 取消。
 * 「取消」才删行，降级永远只是改状态，档案里始终留得住。
 */
export async function toggleMastery(wordId: number): Promise<MasteryStatus> {
  const status = await masteryStatus(wordId);
  if (status === 'mastered') await clearMastery(wordId);
  else await markMastered(wordId);
  return await masteryStatus(wordId);
}

/** 批量标记走一次 bulkPut：词库页多选可以一次勾上百个词，逐词写会打上百次事务。 */
export async function markMasteredBulk(wordIds: number[], now = Date.now()): Promise<number> {
  const rows: Mastery[] = [];
  for (const wordId of wordIds) {
    const existing = await getMastery(wordId);
    // 已经是已掌握的词原样留着，别把它的 markedAt 刷成这一刻。
    if (existing?.status === 'mastered') continue;
    rows.push(newMasteryRow(wordId, 'mastered', now, existing?.markedAt));
  }
  if (rows.length) await db.masteries.bulkPut(rows);
  return rows.length;
}

export async function clearMasteryBulk(wordIds: number[]): Promise<number> {
  if (wordIds.length === 0) return 0;
  await db.masteries.bulkDelete(wordIds);
  return wordIds.length;
}

/**
 * 评分之后唯一的联动入口，由 gradeReview 调用。判定只看「这一次回忆成没成」，
 * 一次都不参考排期长度——间隔多少天是 FSRS 的事，不拿它当掌握的证据。
 * - 忘记（Again）：已掌握 → 需巩固；本来就需巩固的原样不动；
 * - 困难 / 良好 / 优秀：算这次回忆成功，需巩固 → 已掌握；
 * - 两种转换都只改同一行的 status，markedAt 不变，所以档案永不重复建、也不会掉记录；
 * - 从没标过的词不进档案：掌握只能由用户主动发起。
 */
export async function applyReviewOutcome(
  wordId: number,
  grade: FsrsGrade,
  now = Date.now(),
): Promise<MasteryStatus> {
  const row = await getMastery(wordId);
  if (!row) return 'learning';

  const next: Mastery['status'] = grade === Rating.Again ? 'needs_reinforcement' : 'mastered';
  if (next === row.status) return row.status;
  await db.masteries.put({ ...row, status: next, updatedAt: now });
  return next;
}

export async function getMasteredCount(): Promise<number> {
  return await db.masteries.where('status').equals('mastered').count();
}

export async function getNeedsReinforcementCount(): Promise<number> {
  return await db.masteries.where('status').equals('needs_reinforcement').count();
}

// 备份里的掌握行可能来自旧版本或被手改过，一律按最严口径重校验：
// 状态只认库内写得出的两个字面量，缺 wordId、指向已删词、状态非法的行直接丢掉，
// 不让一份脏备份把整个恢复流程带崩。
export function sanitizeMasteriesForRestore(payload: unknown, validWordIds: Set<number>, now: number): Mastery[] {
  if (!Array.isArray(payload)) return [];
  const byWordId = new Map<number, Mastery>();
  for (const raw of payload as Partial<Mastery>[]) {
    if (!raw || typeof raw.wordId !== 'number') continue;
    const status = normalizeMasteryStatus(raw.status);
    // learning 在这种行里等价于「没有档案」，不占位。
    if (!status) continue;
    if (!validWordIds.has(raw.wordId)) continue;
    byWordId.set(raw.wordId, newMasteryRow(
      raw.wordId,
      status,
      typeof raw.updatedAt === 'number' && raw.updatedAt > 0 ? raw.updatedAt : now,
      typeof raw.markedAt === 'number' && raw.markedAt > 0 ? raw.markedAt : now,
    ));
  }
  return [...byWordId.values()];
}

/**
 * 恢复用的合并口径：备份自带状态就按它来；
 * 老备份没这个字段时，把备份里被旧版当成「已牢记」的词补成已掌握，
 * 免得升级/恢复一次就把用户亲手标过的东西丢了。
 */
export function masteriesForRestore(
  payload: unknown,
  validWordIds: Set<number>,
  graduatedIds: number[],
  now: number,
): Mastery[] {
  const rows = sanitizeMasteriesForRestore(payload, validWordIds, now);
  const known = new Set(rows.map(row => row.wordId));
  for (const wordId of graduatedIds) {
    if (known.has(wordId) || !validWordIds.has(wordId)) continue;
    rows.push(newMasteryRow(wordId, 'mastered', now));
  }
  return rows;
}
