import Dexie, { type Table } from 'dexie';
import { migrateReviewRow } from './migrate';

export interface Word {
  id?: number;
  thai: string;
  // 按音节顺序存成字符串：'mid' 是单音节，'mid-high' 是双音节。字段没建索引，
  // 所以扩展取值形态不需要 Dexie 版本升级，历史单值行天然就是长度为 1 的序列。
  // 读写一律走 lib/tones.ts 的 toneSeq* / normalizeToneSeq，不要就地 split。
  toneMark: string;
  meaning: string;
  pos: string;
  example: string;
  note: string;
  tags: string[];
  romanization?: string;
  exampleRoman?: string;
  exampleMeaning?: string;
  groupId?: number;
  createdAt: number;
  updatedAt: number;
}

// 一张 FSRS 卡片在库里的样子。字段名沿用六档时代那一套（含 state 索引），
// 语义已经整个换成 ts-fsrs 的 Card：state 存卡片状态（New/Learning/Review/Relearning），
// difficulty/stability 重新变成引擎算出来的真参数。历史行的口径由 fsrsVer 标记区分。
export interface ReviewState {
  wordId: number;
  difficulty: number;
  stability: number;
  reps: number;
  lapses: number;
  lastReview: number;
  nextReview: number;
  state: number;
  elapsedDays: number;
  scheduledDays: number;
  /** 排期口径版本，见 db/migrate.ts 的 FSRS_REVIEW_VERSION；缺失即六档时代遗留行 */
  fsrsVer?: number;
  /** 短间隔重学的当日配额记账：日期口径同 todayStr()，跨天直接作废所以不需要清理 */
  relearnDate?: string;
  relearnCount?: number;
}

export interface ErrorRecord {
  id?: number;
  wordId: number;
  errorType: string;
  question: string;
  userAnswer: string;
  correctAnswer: string;
  timestamp: number;
  date: string;
}

export interface StubbornWord {
  wordId: number;
  errorCount: number;
  addedAt: number;
  // 0 = 未掌握，1 = 已掌握。IndexedDB 不接受布尔值作为索引键，布尔记录会消失在
  // mastered 索引之外，索引查询永远命中不到。
  mastered: 0 | 1;
}

export interface MinimalPairGroup {
  id?: number;
  name: string;
  wordIds: number[];
  createdAt: number;
}

export interface GrammarExample {
  thai: string;
  meaning: string;
  blank?: string;
  roman?: string;
}

export interface GrammarPoint {
  id?: number;
  title: string;
  content: string;
  patterns: string[];
  examples: GrammarExample[];
  order: number;
  note?: string;
  isUserCreated?: boolean;
  createdAt?: number;
  updatedAt?: number;
}

export interface ColloquialNote {
  id?: number;
  original: string;
  spoken: string;
  explanation: string;
  createdAt: number;
}

export interface DailyStat {
  date: string;
  newWords: number;
  reviewsDone: number;
  streakDays: number;
}

export interface Setting {
  key: string;
  value: string;
}

export interface VoiceClip {
  id?: number;
  wordId: number;
  // Blob 直接走 IndexedDB 的结构化克隆，不参与索引；只有导出备份时才转 base64。
  blob: Blob;
  mime: string;
  // 文件选择回退路径拿不到时长，留空表示未知。
  durationMs?: number;
  createdAt: number;
}

// 单词速刷的长期状态。主键直接是词的 id（不是 ++id），所以一个词天然只有一行，
// 重复判定走 put 覆盖；和 reviewStates 完全平行，不含任何排期字段。
export interface SpeedStatus {
  wordId: number;
  status: 'known' | 'unknown';
  updatedAt: number;
}

// 用户口径的「我记住它了吗」，和 FSRS 的排期状态是两回事：
// 掌握状态不决定哪天复习，FSRS 排期也不改写掌握状态，两边只在评分那一刻交换一次事件。
// 缺行就是 learning（没主动标过），不为它写一行垃圾数据。
export type MasteryStatus = 'learning' | 'mastered' | 'needs_reinforcement';

export interface Mastery {
  wordId: number;
  /** learning 只出现在读取侧的默认值里，库里存的是 mastered / needs_reinforcement */
  status: Exclude<MasteryStatus, 'learning'>;
  /** 第一次被标为已掌握的时刻，>0 就算进过掌握档案，降级成需巩固时这个值不清零 */
  markedAt: number;
  updatedAt: number;
}

export const MASTERY_STATUSES: readonly Exclude<MasteryStatus, 'learning'>[] = ['mastered', 'needs_reinforcement'];

export function normalizeMasteryStatus(value: unknown): Mastery['status'] | null {
  return MASTERY_STATUSES.includes(value as Mastery['status']) ? value as Mastery['status'] : null;
}

export function newMasteryRow(wordId: number, status: Mastery['status'], now: number, markedAt?: number): Mastery {
  return {
    wordId,
    status,
    markedAt: markedAt && markedAt > 0 ? markedAt : now,
    updatedAt: now,
  };
}

export interface ReferenceWord {
  id?: number;
  thai: string;
  meaning: string;
  pos: string;
  toneMark: string;
  source: string;
}

export class ThaiLearnDB extends Dexie {
  words!: Table<Word>;
  reviewStates!: Table<ReviewState>;
  errorRecords!: Table<ErrorRecord>;
  stubbornWords!: Table<StubbornWord>;
  minimalPairGroups!: Table<MinimalPairGroup>;
  grammarPoints!: Table<GrammarPoint>;
  colloquialNotes!: Table<ColloquialNote>;
  dailyStats!: Table<DailyStat>;
  settings!: Table<Setting>;
  referenceWords!: Table<ReferenceWord>;
  voiceClips!: Table<VoiceClip>;
  speedStatuses!: Table<SpeedStatus>;
  masteries!: Table<Mastery>;

  constructor(name = 'ThaiLearnDB') {
    super(name);
    // Only indexed fields belong here; extra record fields persist without a
    // version bump, which keeps existing FSRS / error / streak data untouched.
    this.version(1).stores({
      words: '++id, thai, createdAt, updatedAt, groupId, *tags',
      reviewStates: 'wordId, nextReview, state',
      errorRecords: '++id, wordId, date, errorType, timestamp',
      stubbornWords: 'wordId, errorCount, mastered',
      minimalPairGroups: '++id, name, createdAt',
      grammarPoints: '++id, order',
      colloquialNotes: '++id, createdAt',
      dailyStats: 'date',
      settings: 'key',
      referenceWords: '++id, thai, meaning',
    });
    // v1 wrote mastered as a boolean, which is not a valid IndexedDB key, so those
    // rows never entered the mastered index. Rewrite the values only: the key stays
    // wordId and every other field is carried over untouched.
    this.version(2).stores({
      stubbornWords: 'wordId, errorCount, mastered',
    }).upgrade(tx => tx.table('stubbornWords').toCollection().modify(row => {
      // 严格归一化：只承认 0 和 1，其余值（boolean、缺失、意外的数字）一律重算，
      // 否则 mastered=2 这类脏数据会绕过 0|1 类型约束继续留在索引里。
      if (row.mastered !== 0 && row.mastered !== 1) row.mastered = row.mastered === true ? 1 : 0;
    }));
    // v3 只声明一张新表：现有 10 张表的索引定义原样继承，不写 upgrade 就不动任何历史数据。
    this.version(3).stores({
      voiceClips: '++id, wordId, createdAt',
    });
    // v4 同理：只加速刷状态表，status 建索引用于「不认识/未练习」计数，
    // updatedAt 只作记录字段不参与查询。不写 upgrade，老数据一律原样保留。
    this.version(4).stores({
      speedStatuses: 'wordId, status',
    });
    // v5 做两件事：加一张掌握状态表，并把六档时代的排期行换算成 FSRS 卡片行。
    // 索引一个没动（reviewStates 仍是 wordId, nextReview, state），排期表结构不变，
    // 只重写行内容：到期时刻原样保留，旧 difficulty/stability 不当参数用。
    // 换算规则在 db/migrate.ts，备份恢复走同一个函数，所以升级过一次的设备和
    // 从旧备份恢复的设备得到的是同一套结果。
    this.version(5).stores({
      masteries: 'wordId, status, markedAt',
    }).upgrade(async tx => {
      const now = Date.now();
      const legacy = await tx.table('reviewStates').toArray();
      const rows: ReviewState[] = [];
      const masteryRows: Mastery[] = [];
      for (const raw of legacy) {
        const migrated = migrateReviewRow(raw, now);
        if (!migrated) continue;
        rows.push(migrated.row);
        // 旧版「已牢记」是用户亲手判的，语义正好落在新的掌握档案上。
        if (migrated.graduated) masteryRows.push(newMasteryRow(migrated.row.wordId, 'mastered', now));
      }
      await tx.table('reviewStates').bulkPut(rows);
      if (masteryRows.length) await tx.table('masteries').bulkPut(masteryRows);
    });
  }
}

export const db = new ThaiLearnDB();

export async function getSetting(key: string, defaultValue: string = ''): Promise<string> {
  const setting = await db.settings.get(key);
  return setting?.value ?? defaultValue;
}

export async function setSetting(key: string, value: string): Promise<void> {
  await db.settings.put({ key, value });
}

export async function getStubbornThreshold(): Promise<number> {
  const val = await getSetting('stubbornThreshold', '3');
  return parseInt(val, 10) || 3;
}

// Backups exported before version 2 hold mastered as a boolean; restoring them
// must not put that value back into the indexed field.
export function normalizeStubbornMastered(value: unknown): 0 | 1 {
  return value === 1 || value === true ? 1 : 0;
}

/** 应用统一的本地自然日口径；传 at 是为了把某个时刻归到它自己那一天（跨天重置计数用）。 */
export function todayStr(at: number | Date = Date.now()): string {
  const d = at instanceof Date ? at : new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export async function getOrCreateDailyStat(date?: string): Promise<DailyStat> {
  const d = date || todayStr();
  let stat = await db.dailyStats.get(d);
  if (!stat) {
    stat = { date: d, newWords: 0, reviewsDone: 0, streakDays: 0 };
    await db.dailyStats.put(stat);
  }
  return stat;
}

export async function updateStreak(): Promise<number> {
  const today = todayStr();
  const stat = await getOrCreateDailyStat(today);

  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  const yStr = `${yesterday.getFullYear()}-${String(yesterday.getMonth() + 1).padStart(2, '0')}-${String(yesterday.getDate()).padStart(2, '0')}`;
  const yStat = await db.dailyStats.get(yStr);

  if (yStat && yStat.streakDays > 0) {
    stat.streakDays = yStat.streakDays + 1;
  } else if (stat.streakDays === 0) {
    stat.streakDays = 1;
  }
  await db.dailyStats.put(stat);
  return stat.streakDays;
}
