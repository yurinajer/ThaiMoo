// 复习机制回归测试：FSRS 四档评分、10 分钟短间隔重学 + 当日上限、独立掌握状态、六档历史迁移与备份兼容。
// 运行：node tests/review-fsrs.test.mjs
// 隔离性：只在 node 进程内的 fake-indexeddb（内存实现）里建库，进程退出即消失，
// 不会接触浏览器里的 ThaiLearnDB、本地学习数据或线上数据。
import 'fake-indexeddb/auto';
import { readFileSync } from 'node:fs';
import { createServer } from 'vite';

const results = [];
let failed = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failed++;
}
const json = (v) => JSON.stringify(v);
// 注释里出现的字段名不算代码：源码级断言先看剥掉注释的正文。
const codeOnly = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const race = (promise, label, ms = 15000) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error(`超时：${label}`)), ms)),
]);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// 下面这些口径冻结在测试里，不跟随生产代码走：改数字必须同时改这里。
const WANT_RETENTION = 0.9;
const WANT_MAX_INTERVAL_DAYS = 3650;
const WANT_MIN_RELEARN = 10 * MINUTE;
const WANT_SHORT_AGAIN_MAX = 3;
const WANT_GRADUATED_START_DAYS = 21;
// 旧版「永不复习」用 Number.MAX_SAFE_INTEGER 当哨兵，现在任何评分都不许再排出那种时刻。
const NEVER_REVIEW_LIKE = Date.UTC(2100, 0, 1);

async function main() {
  const server = await createServer({
    configFile: false,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true },
    optimizeDeps: { noDiscovery: true, include: [] },
  });

  let db, review, fsrs, migrate, mastery, todayStr, ThaiLearnDB;
  try {
    ({ db, todayStr, ThaiLearnDB } = await server.ssrLoadModule('/src/db/index.ts'));
    review = await server.ssrLoadModule('/src/db/review.ts');
    fsrs = await server.ssrLoadModule('/src/db/fsrs.ts');
    migrate = await server.ssrLoadModule('/src/db/migrate.ts');
    mastery = await server.ssrLoadModule('/src/db/mastery.ts');
  } finally {
    await server.close();
  }

  const {
    REVIEW_GRADES, Rating, State, parseReviewGrade, gradeReview, reviewPreviews, previewGrades,
    initNewWordReview, getReviewState, getDueReviewStates, getNewWordsWithoutReview, formatDueLabel,
    cardOfReviewState, shortRelearnUsed,
  } = review;
  const {
    DESIRED_RETENTION, MAX_INTERVAL_DAYS, MIN_RELEARN_DELAY_MS, SHORT_AGAIN_MAX_PER_DAY,
    nextLocalDayStartMs, localStartOfDayMs, dayAlignDelay, intervalModifier, daysToStability,
    initialDifficulty, resolveDue,
  } = fsrs;
  const { FSRS_REVIEW_VERSION, GRADUATED_START_DAYS, isLegacyGraduated, migrateReviewRow, normalizeReviewRows } = migrate;
  const {
    MASTERY_STATUS_LABEL, markMastered, markMasteredBulk, clearMastery,
    toggleMastery, masteryStatus, loadMasteries, masteryStatusOf, applyReviewOutcome,
    getMasteredCount, getNeedsReinforcementCount, sanitizeMasteriesForRestore, masteriesForRestore,
  } = mastery;

  const mkWord = (id, thai, meaning) => ({
    id, thai, meaning, toneMark: 'mid', pos: '', example: '', note: '', tags: ['FSRS测试'],
    createdAt: 1000, updatedAt: 1000,
  });
  // 手工铺一张已进复习态的老卡：稳定度按「days 天后到期」反推，断言因此与引擎参数解耦。
  const putReviewCard = async (wordId, days) => {
    const now = Date.now();
    await db.reviewStates.put({
      wordId,
      difficulty: initialDifficulty(Rating.Good),
      stability: daysToStability(days),
      reps: 4, lapses: 1,
      lastReview: now - days * DAY,
      nextReview: now,
      state: State.Review,
      elapsedDays: days, scheduledDays: days,
      fsrsVer: FSRS_REVIEW_VERSION,
    });
  };

  await race(db.words.bulkAdd([
    mkWord(1, 'ก', '甲'), mkWord(2, 'ข', '乙'), mkWord(3, 'ค', '丙'),
    mkWord(4, 'ง', '丁'), mkWord(5, 'จ', '戊'), mkWord(6, 'ฉ', '己'),
  ]), 'seed words');

  // ---------- 1. 表结构：v5 只多一张掌握表 ----------
  check('Dexie 版本为 5（v5 加掌握表并换算历史排期）', db.verno === 5, `实际 ${db.verno}`);
  check('masteries 主键是 wordId', db.masteries.schema.primKey.keyPath === 'wordId',
    `实际 ${db.masteries.schema.primKey.keyPath}`);
  check('masteries 索引是 markedAt + status',
    json(db.masteries.schema.indexes.map(i => i.name).sort()) === json(['markedAt', 'status']),
    `实际 ${json(db.masteries.schema.indexes.map(i => i.name))}`);
  check('reviewStates 索引未被改动（仍只有 nextReview、state）',
    json(db.reviewStates.schema.indexes.map(i => i.name).sort()) === json(['nextReview', 'state']),
    `实际 ${json(db.reviewStates.schema.indexes.map(i => i.name))}`);
  check('fsrsVer 只是普通字段，没进索引', db.reviewStates.schema.indexes.every(i => i.name !== 'fsrsVer'));

  // ---------- 2. 四档：文案与档位同源，越界档位报错 ----------
  check('评分档共 4 个', REVIEW_GRADES.length === 4, `实际 ${REVIEW_GRADES.length}`);
  check('四档 = Again/Hard/Good/Easy 且中文文案不变',
    json(REVIEW_GRADES.map(s => [s.grade, s.label])) === json([[1, '忘记'], [2, '困难'], [3, '良好'], [4, '优秀']]),
    `实际 ${json(REVIEW_GRADES.map(s => [s.grade, s.label]))}`);
  check('每档都有判定标准（按钮 title 与规则框共用）', REVIEW_GRADES.every(s => (s.hint ?? '').length > 4));
  for (const bad of [0, 5, 6, -1, 'x', null, undefined, NaN]) {
    let threw = false;
    try { parseReviewGrade(bad); } catch { threw = true; }
    check(`parseReviewGrade(${json(bad)}) 报错而不是静默降级`, threw);
  }
  check('四档各自解析回原值', REVIEW_GRADES.every(s => parseReviewGrade(String(s.grade)) === s.grade));
  // formatDueLabel 现在吃 dayAlignDelay 摊平后的结果，这里先喂「同一天之内」的纯时长。
  const sameDay = ms => ({ delayMs: ms, labelMs: ms, crossDay: false });
  check('间隔标签覆盖分钟/小时/天/月/年',
    json([10 * MINUTE, 5 * HOUR, 3 * DAY, 90 * DAY, 500 * DAY].map(sameDay).map(formatDueLabel)) === json(['10分钟', '5小时', '3天', '3个月', '1.4年']),
    `实际 ${[10 * MINUTE, 5 * HOUR, 3 * DAY, 90 * DAY, 500 * DAY].map(ms => formatDueLabel(sameDay(ms))).join(' | ')}`);
  check('没跨零点就不许念成「明天」', formatDueLabel({ delayMs: 23 * HOUR, labelMs: 23 * HOUR, crossDay: false }) === '23小时');
  check('跨了零点又不足一天，读数换成「明天」', formatDueLabel({ delayMs: 10 * MINUTE, labelMs: 10 * MINUTE, crossDay: true }) === '明天');

  // ---------- 3. 引擎参数：90% 保留率 + 上限，且不再有旧版毕业机制 ----------
  check('desired retention = 0.9', DESIRED_RETENTION === WANT_RETENTION, `实际 ${DESIRED_RETENTION}`);
  check('r=0.9 时间隔系数为 1（稳定度即天数）', Math.abs(intervalModifier() - 1) < 1e-9, `实际 ${intervalModifier()}`);
  check('最大间隔 = 10 年而不是引擎默认的 100 年', MAX_INTERVAL_DAYS === WANT_MAX_INTERVAL_DAYS, `实际 ${MAX_INTERVAL_DAYS}`);
  check('最短重学落地 = 10 分钟', MIN_RELEARN_DELAY_MS === WANT_MIN_RELEARN, `实际 ${MIN_RELEARN_DELAY_MS}`);
  check('当天短间隔重学上限 = 3 次', SHORT_AGAIN_MAX_PER_DAY === WANT_SHORT_AGAIN_MAX, `实际 ${SHORT_AGAIN_MAX_PER_DAY}`);
  check('旧的「当天再忘就硬推一天」常数已删', fsrs.SAME_DAY_AGAIN_DELAY_MS === undefined);
  check('次日落点是下一个本地零点', (() => {
    const at = new Date();
    at.setHours(14, 30, 0, 0);
    const next = new Date(nextLocalDayStartMs(at.getTime()));
    return next.getHours() === 0 && next.getMinutes() === 0 && next.getDate() !== at.getDate();
  })(), `实际 ${new Date(nextLocalDayStartMs(Date.now())).toISOString()}`);
  check('复习排期层不再导出旧六档表与毕业符号',
    ['GRADE_TABLE', 'NEVER_REVIEW', 'gradeSpec', 'nextReviewTime', 'isGraduated', 'unggraduateWord',
      'getGraduatedCount', 'getGraduatedReviewStates'].every(k => review[k] === undefined),
    `残留 ${Object.keys(review).filter(k => k.match(/graduat|GRADE_TABLE|NEVER_REVIEW|nextReviewTime|^gradeSpec$/)).join()}`);

  // ---------- 4. 忘记的短间隔重学：10 分钟步长、当天最多 3 次、用完推次日 ----------
  const newWordsTotal = async () => (await race(db.dailyStats.toArray(), 'stats4'))
    .reduce((sum, s) => sum + (s.newWords || 0), 0);
  const newWordsBefore = await newWordsTotal();

  const previews0 = await race(reviewPreviews(1), 'previews new');
  check('新卡四档预览按 忘记 ≤ 困难 ≤ 良好 ≤ 优秀 递增',
    previews0.every((p, i) => i === 0 || previews0[i - 1].delayMs <= p.delayMs),
    `实际 ${previews0.map(p => p.delayMs).join('/')}`);
  check('新卡每一档都至少 10 分钟后到期（引擎原本给 1 分钟）',
    previews0.every(p => p.delayMs >= WANT_MIN_RELEARN), `实际 ${previews0.map(p => p.intervalLabel).join('/')}`);
  check('预览标签与延后一致（按钮写的就是要排的）',
    previews0.every(p => formatDueLabel(dayAlignDelay(p.dueMs - p.delayMs, p.dueMs)) === p.intervalLabel));
  // 距离零点不足 10 分钟时，这一步本来就跨到第二天，读数换成「明天」才是真话。
  const newAgainExpect = todayStr(previews0[0].dueMs) === todayStr(previews0[0].dueMs - previews0[0].delayMs)
    ? '10分钟' : '明天';
  check('没评过分的卡：忘记预览就是 10 分钟重学',
    previews0[0].delayMs === WANT_MIN_RELEARN && previews0[0].intervalLabel === newAgainExpect,
    `实际 ${previews0[0].delayMs}ms / ${previews0[0].intervalLabel}（期望 ${newAgainExpect}）`);

  {
    const before = Date.now();
    const out = await race(gradeReview(1, Rating.Again), 'new again');
    check('新词选忘记之后 10 分钟后回来', out.nextReview >= before + WANT_MIN_RELEARN && out.nextReview < before + HOUR, `实际 +${out.nextReview - before}ms`);
    check('忘记之后暂时不在到期名单里（还没到点）',
      (await race(getDueReviewStates(), 'due1')).some(s => s.wordId === 1) === false);
    const st = await race(getReviewState(1), 'state1');
    check('忘记把新词带进重学步骤（状态=学习中）', st.state === State.Learning, `实际 state=${st.state}`);
    check('评分写全 FSRS 卡片字段并打上版本标记',
      st.fsrsVer === FSRS_REVIEW_VERSION && st.reps === 1
        && st.stability > 0 && st.difficulty >= 1 && st.difficulty <= 10 && st.elapsedDays >= 0,
      json({ fsrsVer: st.fsrsVer, reps: st.reps, lapses: st.lapses, d: st.difficulty, s: st.stability }));
    check('新词的第一次忘记不计遗忘（引擎只在复习态掉落时记 lapse）', st.lapses === 0, `实际 ${st.lapses}`);
    check('忘记之后 lastReview 记的是评分这一刻', st.lastReview >= before && st.lastReview <= Date.now());
    check('抽进复习的词不会回流成新词', (await race(getNewWordsWithoutReview(), 'pool1')).includes(1) === false);
    check('第 1 次忘记记入当天额度（日期 = 今天，次数 = 1）',
      st.relearnDate === todayStr(before) && st.relearnCount === 1 && shortRelearnUsed(st, before) === 1,
      json({ relearnDate: st.relearnDate, relearnCount: st.relearnCount }));
    // 时间快进 11 分钟：短间隔重学的词要能自己回到到期队列，不用等第二天。
    await race(db.reviewStates.update(1, { nextReview: st.nextReview - 11 * MINUTE }), 'fast-forward');
    check('10 分钟一过它就回到到期队列（当天可再考）',
      (await race(getDueReviewStates(), 'due1b')).some(s => s.wordId === 1));
  }

  // 同一个词当天再忘：继续给 10 分钟，直到用完 3 个名额。
  {
    const before2 = Date.now();
    const out2 = await race(gradeReview(1, Rating.Again), 'again 2');
    check('当天第 2 次忘记仍是 10 分钟步长（不再一律推一天）',
      out2.nextReview >= before2 + WANT_MIN_RELEARN && out2.nextReview < before2 + HOUR, `实际 +${out2.nextReview - before2}ms`);
    const st2 = await race(getReviewState(1), 'state1b');
    check('额度累加到 2，卡片仍留在重学步骤（FSRS 状态没被改写）',
      st2.relearnCount === 2 && st2.state === State.Learning, json({ count: st2.relearnCount, state: st2.state }));

    const before3 = Date.now();
    const out3 = await race(gradeReview(1, Rating.Again), 'again 3');
    check('当天第 3 次忘记仍是 10 分钟步长',
      out3.nextReview >= before3 + WANT_MIN_RELEARN && out3.nextReview < before3 + HOUR, `实际 +${out3.nextReview - before3}ms`);
    check('第 3 次用掉最后一个名额', (await race(getReviewState(1), 'state1c')).relearnCount === WANT_SHORT_AGAIN_MAX);

    const before4 = Date.now();
    const out4 = await race(gradeReview(1, Rating.Again), 'again 4');
    check('第 4 次忘记不再排短间隔，改排到次日',
      out4.nextReview >= nextLocalDayStartMs(before4) && todayStr(out4.nextReview) !== todayStr(before4),
      `实际 +${Math.round((out4.nextReview - before4) / MINUTE)}分钟`);
    const st4 = await race(getReviewState(1), 'state1d');
    check('用满之后额度不再往上加（最多记 3 次）', st4.relearnCount === WANT_SHORT_AGAIN_MAX, `实际 ${st4.relearnCount}`);
    check('排到次日也不改 FSRS 卡片状态', st4.state === State.Learning, `实际 state=${st4.state}`);

    const before5 = Date.now();
    const out5 = await race(gradeReview(1, Rating.Again), 'again 5');
    check('次日之前再怎么忘都只排到次日（当天不再刷圈）',
      out5.nextReview >= nextLocalDayStartMs(before5) && todayStr(out5.nextReview) !== todayStr(before5),
      `实际 +${Math.round((out5.nextReview - before5) / MINUTE)}分钟`);

    const pv = await race(reviewPreviews(1), 'previews capped');
    const out6 = await race(gradeReview(1, Rating.Again), 'again 6');
    check('额度用完后按钮也写着次日（预览与评分同一条路径）',
      Math.abs(pv[0].dueMs - out6.nextReview) < 5 * MINUTE && todayStr(pv[0].dueMs) !== todayStr(before5),
      `预览 ${pv[0].intervalLabel} / 实际 +${Math.round((out6.nextReview - before5) / MINUTE)}分钟`);

    const row6 = await race(getReviewState(1), 'state1-cap');
    const card6 = cardOfReviewState(row6, before5);
    // 按钮读的就是库里那一行：从 nextReview 反推出来的标签必须与评分返回的完全相同。
    check('评分返回的读数能由库里的 nextReview 原样重算',
      formatDueLabel(dayAlignDelay(row6.lastReview, row6.nextReview)) === out6.intervalLabel,
      `库 ${new Date(row6.nextReview).toString()} / 按钮 ${out6.intervalLabel}`);
    check('排到更晚日期的忘记不再写「N分钟/N小时」',
      todayStr(row6.nextReview) !== todayStr(row6.lastReview) && out6.intervalLabel === '明天',
      `实际 ${out6.intervalLabel} / +${Math.round((row6.nextReview - row6.lastReview) / MINUTE)}分钟`);
    check('困难 / 良好 / 优秀完全不看法额有没有用完',
      json(previewGrades(card6, before5, WANT_SHORT_AGAIN_MAX).slice(1)) === json(previewGrades(card6, before5, 0).slice(1)),
      json(previewGrades(card6, before5, WANT_SHORT_AGAIN_MAX).map(p => p.intervalLabel)));
    check('良好档仍走引擎自己的排期',
      previewGrades(card6, before5, WANT_SHORT_AGAIN_MAX)[2].dueMs >= before5 + WANT_MIN_RELEARN);
  }

  // 跨自然日：额度按今天这个日期归档，昨天那一档不顶掉今天的重新开始。
  {
    const row = await race(getReviewState(1), 'state1e');
    await race(db.reviewStates.update(1, { relearnDate: todayStr(Date.now() - DAY) }), 'roll day');
    check('日期一过当天额度读作 0（跨天重置不需要清理写入）',
      shortRelearnUsed(await race(getReviewState(1), 'state1f'), Date.now()) === 0);
    check('昨天用掉的 3 次仍留在行里，只是不再算今天',
      (await race(getReviewState(1), 'state1g')).relearnCount === WANT_SHORT_AGAIN_MAX);
    const before = Date.now();
    const out = await race(gradeReview(1, Rating.Again), 'again next day');
    check('次日忘记重新按 10 分钟步长给额度',
      out.nextReview >= before + WANT_MIN_RELEARN && out.nextReview < before + HOUR, `实际 +${out.nextReview - before}ms`);
    const rolled = await race(getReviewState(1), 'state1h');
    check('额度记到新的一天名下，次数从 1 重新开始',
      rolled.relearnDate === todayStr(before) && rolled.relearnCount === 1, json({ d: rolled.relearnDate, c: rolled.relearnCount }));
    check('短间隔重学不把词退回新词池', (await race(getNewWordsWithoutReview(), 'pool4')).includes(1) === false);
    check('重学多少次都不加今日新词数', (await newWordsTotal()) === newWordsBefore, `实际 ${await newWordsTotal()}`);
  }

  // 次数只活在排期行里：换个连接重开一次库，读回来还是同一个数。
  {
    const reopened = new ThaiLearnDB('ThaiLearnDB');
    try {
      const row = await race(reopened.reviewStates.get(1), 'reopen row');
      check('重新打开应用后当天额度仍在（数据在库里，不在进程内存里）',
        row.relearnCount === 1 && row.relearnDate === todayStr(), json({ c: row.relearnCount, d: row.relearnDate }));
      check('重开后 FSRS 卡片字段也完好',
        row.fsrsVer === FSRS_REVIEW_VERSION && row.state === State.Learning && row.reps > 0 && row.stability > 0,
        json({ ver: row.fsrsVer, state: row.state, reps: row.reps }));
    } finally {
      reopened.close();
    }
  }

  // ---------- 5. 学习/复习态流转：间隔随表现自己变长 ----------
  {
    await race(initNewWordReview(2), 'init 2');
    const g1 = await race(gradeReview(2, Rating.Good), '2 good 1');
    const g2 = await race(gradeReview(2, Rating.Good), '2 good 2');
    const g3 = await race(gradeReview(2, Rating.Good), '2 good 3');
    check('连续良好最终脱离学习步骤', g1.state === State.Learning && g3.state === State.Review,
      `实际 ${[g1.state, g2.state, g3.state].join('→')}`);
    check('连续良好的间隔一档比一档长', g1.delayMs < g2.delayMs && g2.delayMs < g3.delayMs,
      `实际 ${[g1.delayMs, g2.delayMs, g3.delayMs].map(ms => Math.round(ms / MINUTE)).join('/')} 分钟`);
    check('间隔不再是六档里那几个定值', ![WANT_MIN_RELEARN, DAY, 3 * DAY, 7 * DAY, 14 * DAY].includes(g3.delayMs),
      `实际 ${g3.delayMs}ms`);

    const before = Date.now();
    const lapse = await race(gradeReview(2, Rating.Again), '2 again in review');
    const st = await race(getReviewState(2), 'state2c');
    check('隔了几天再忘记 → 状态转为重学', lapse.state === State.Relearning, `实际 state=${lapse.state}`);
    check('复习态忘记只等 10 分钟（没有被硬推一天）',
      lapse.nextReview >= before + WANT_MIN_RELEARN && lapse.nextReview < before + DAY,
      `实际 +${lapse.nextReview - before}ms`);
    check('忘记累加 lapses 且 reps 连续', st.lapses === 1 && st.reps === 4, json({ reps: st.reps, lapses: st.lapses }));

    const re = await race(gradeReview(2, Rating.Good), '2 good after relearn');
    check('重学之后重新排回复习态', re.state === State.Review, `实际 state=${re.state}`);
    check('重学后的间隔短于忘记之前', re.delayMs < g3.delayMs,
      `实际 ${Math.round(re.delayMs / DAY) || (re.delayMs / HOUR).toFixed(1)}小时 vs ${Math.round(g3.delayMs / DAY)}天`);
  }

  // ---------- 6. 档位强弱 + 预览即排期 ----------
  {
    await putReviewCard(3, 10);
    const pv = await race(reviewPreviews(3), 'previews 3');
    check('同一张老卡：忘记 < 困难 < 良好 < 优秀',
      pv[0].delayMs < pv[1].delayMs && pv[1].delayMs < pv[2].delayMs && pv[2].delayMs < pv[3].delayMs,
      `实际 ${pv.map(p => p.intervalLabel).join(' / ')}`);
    const easy = await race(gradeReview(3, Rating.Easy), '3 easy');
    check('按优秀之后确实排到预览说好的时刻', Math.abs(easy.nextReview - pv[3].dueMs) < 5 * MINUTE,
      `预览 ${pv[3].dueMs} 实际 ${easy.nextReview}`);
    check('优秀之后以天为单位计间隔', easy.delayMs >= DAY, `实际 +${Math.round(easy.delayMs / HOUR)}小时`);
    check('优秀不累加遗忘数', (await race(getReviewState(3), 'state3easy')).lapses === 1);

    await putReviewCard(4, 30);
    const pv4 = await race(reviewPreviews(4), 'previews 4');
    const hard = await race(gradeReview(4, Rating.Hard), '4 hard');
    check('按困难之后同样对齐预览', Math.abs(hard.nextReview - pv4[1].dueMs) < 5 * MINUTE,
      `预览 ${pv4[1].dueMs} 实际 ${hard.nextReview}`);
    check('困难不算遗忘（lapses 不变）', (await race(getReviewState(4), 'state4hard')).lapses === 1);
    check('长间隔卡按困难仍然排到多日之后', hard.delayMs >= DAY, `实际 +${Math.round(hard.delayMs / HOUR)}小时`);
  }

  // ---------- 7. 稳定度封顶：再优秀也不会排出百年卡 ----------
  {
    await putReviewCard(5, 2000);
    const before = Date.now();
    const out = await race(gradeReview(5, Rating.Easy), '5 easy huge');
    const delayDays = (out.nextReview - before) / DAY;
    // 引擎按天取整后再套上限，实测最多比 maximum_interval 多 1~2 天；这里守的是「十年量级封顶」而不是精确值。
    check('间隔压在 maximum_interval 量级（不超两天）',
      delayDays <= WANT_MAX_INTERVAL_DAYS + 2, `实际 ${Math.round(delayDays)}天`);
    check('封顶仍然是有限天数，不是旧版的永不复习',
      delayDays >= WANT_MAX_INTERVAL_DAYS - 2 && out.nextReview < NEVER_REVIEW_LIKE,
      `实际 ${Math.round(delayDays)}天 / ${out.nextReview}`);
  }

  // ---------- 8. 纯函数口径：可重复 + 反循环地板单独可测 ----------
  {
    await putReviewCard(6, 12);
    const row = await race(getReviewState(6), 'state6pre');
    const fixed = Date.UTC(2026, 0, 1, 12, 0, 0);
    const card = cardOfReviewState(row, fixed);
    check('纯函数预览对同一张卡逐字节可重复',
      json(previewGrades(card, fixed)) === json(previewGrades(card, fixed)));
    check('预览四档 = 复习页那四档',
      json(previewGrades(card, fixed).map(p => [p.grade, p.label])) === json(REVIEW_GRADES.map(s => [s.grade, s.label])));
    check('卡片换算回读排期字段（difficulty/stability/state/日期）',
      card.difficulty === row.difficulty && card.stability === row.stability && card.state === row.state
        && card.due.getTime() === row.nextReview && card.last_review.getTime() === row.lastReview,
      json([card.difficulty, card.stability, card.state]));
    check('resolveDue 把忘记兜到 10 分钟并算一次短间隔名额',
      json(resolveDue(Rating.Again, { due: new Date(fixed + MINUTE) }, fixed, 0)) === json({ dueMs: fixed + WANT_MIN_RELEARN, shortRelearn: true }));
    check('resolveDue 在第 2、3 次忘记时照样给 10 分钟',
      resolveDue(Rating.Again, { due: new Date(fixed + 5 * MINUTE) }, fixed, 1).dueMs === fixed + WANT_MIN_RELEARN
        && resolveDue(Rating.Again, { due: new Date(fixed + 5 * MINUTE) }, fixed, 2).shortRelearn === true);
    check('resolveDue 用完当天名额后推到次日，且不再记名额',
      (() => {
        const out = resolveDue(Rating.Again, { due: new Date(fixed + 5 * MINUTE) }, fixed, WANT_SHORT_AGAIN_MAX);
        return out.shortRelearn === false && out.dueMs >= nextLocalDayStartMs(fixed) && out.dueMs >= fixed + WANT_MIN_RELEARN;
      })(), json(resolveDue(Rating.Again, { due: new Date(fixed + 5 * MINUTE) }, fixed, 3)));
    check('resolveDue 不把引擎给得更晚的忘记拉早',
      resolveDue(Rating.Again, { due: new Date(fixed + 2 * DAY) }, fixed, 0).dueMs === fixed + 2 * DAY);
    for (const grade of [Rating.Hard, Rating.Good, Rating.Easy]) {
      check(`resolveDue 对档 ${grade} 不受名额影响、不占名额`,
        json(resolveDue(grade, { due: new Date(fixed + 4 * DAY) }, fixed, 9)) === json({ dueMs: fixed + 4 * DAY, shortRelearn: false }));
    }
    check('resolveDue 只搬到期时刻，不碰卡片字段',
      (() => {
        const card = { due: new Date(fixed + MINUTE), stability: 0.4, difficulty: 7.2, reps: 1, lapses: 0, state: State.Learning };
        resolveDue(Rating.Again, card, fixed, 0);
        return card.due.getTime() === fixed + MINUTE && card.stability === 0.4 && card.difficulty === 7.2 && card.state === State.Learning;
      })());
    check('resolveDueMs 这个旧名字已经不存在（只剩一条落地路径）', fsrs.resolveDueMs === undefined);

    // ---- 跨零点边界：读数必须说出卡片真正出现的那一天 ----
    const atClock = (h, m = 0) => {
      const d = new Date();
      d.setHours(h, m, 0, 0);
      return d.getTime();
    };
    const labelAt = (nowMs, dueMs) => formatDueLabel(dayAlignDelay(nowMs, dueMs));
    check('自然日原点就是本地零点（跨天判定从它量起）',
      localStartOfDayMs(atClock(23, 59)) === atClock(0, 0) && localStartOfDayMs(atClock(0, 0)) === atClock(0, 0),
      `实际 ${new Date(localStartOfDayMs(atClock(23, 59))).toString()}`);
    const noon = atClock(12, 0);
    check('正午的 10 分钟短步还在今天，照旧写时长',
      dayAlignDelay(noon, noon + 10 * MINUTE).crossDay === false && labelAt(noon, noon + 10 * MINUTE) === '10分钟',
      `实际 ${labelAt(noon, noon + 10 * MINUTE)}`);
    check('正午推到次日零点写「明天」，不再写「12小时」',
      labelAt(noon, nextLocalDayStartMs(noon)) === '明天', `实际 ${labelAt(noon, nextLocalDayStartMs(noon))}`);
    check('23:45 起 5 分钟没跨零点，仍写「5分钟」',
      labelAt(atClock(23, 45), atClock(23, 50)) === '5分钟', `实际 ${labelAt(atClock(23, 45), atClock(23, 50))}`);
    check('23:50 的 10 分钟整步跨到次日零点 → 明天',
      labelAt(atClock(23, 50), atClock(23, 50) + 10 * MINUTE) === '明天',
      `实际 ${labelAt(atClock(23, 50), atClock(23, 50) + 10 * MINUTE)}`);
    check('23:00 的一小时后落在明天 → 明天',
      labelAt(atClock(23, 0), atClock(23, 0) + HOUR) === '明天');
    check('零点附近的一整天间隔仍按 24 小时读',
      labelAt(atClock(23, 50), atClock(23, 50) + 24 * HOUR) === '1天',
      `实际 ${labelAt(atClock(23, 50), atClock(23, 50) + 24 * HOUR)}`);
    // 引擎的到期永远是 now + 整 n 天，只有零点兜底会挪时间点，所以这条只量口径本身。
    check('多日间隔按自然日数，不被半天余数进位',
      labelAt(atClock(0, 10), atClock(0, 10) + 30 * DAY + 12 * HOUR) === '30天'
        && todayStr(atClock(0, 10) + 30 * DAY + 12 * HOUR) === todayStr(atClock(0, 10) + 30 * DAY),
      `实际 ${labelAt(atClock(0, 10), atClock(0, 10) + 30 * DAY + 12 * HOUR)}`);
    // 全天扫一遍：上限之后的忘记必然落在更晚的日期上，任何时刻都不许再念成时长。
    for (const [h, m] of [[0, 0], [6, 30], [12, 0], [18, 15], [23, 0], [23, 50], [23, 59]]) {
      const now = atClock(h, m);
      const clock = `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
      const due = resolveDue(Rating.Again, { due: new Date(now + 5 * MINUTE) }, now, SHORT_AGAIN_MAX_PER_DAY).dueMs;
      check(`${clock} 达到上限后仍排到次日零点之后（排期算法未动）`,
        due >= nextLocalDayStartMs(now) && due >= now + MIN_RELEARN_DELAY_MS && todayStr(due) !== todayStr(now),
        `实际 ${new Date(due).toString()}`);
      // 整点零点那一刻到期距现在正好一整天，念「1天」也算说对了日子。
      check(`${clock} 的按钮不再用时长冒充今天`,
        !/分钟|小时/.test(labelAt(now, due)), `实际 ${labelAt(now, due)}`);
    }
    check('没到上限时 23:50 的忘记照样只排 10 分钟（修复不碰排期）',
      resolveDue(Rating.Again, { due: new Date(atClock(23, 45)) }, atClock(23, 50), 0).dueMs === atClock(23, 50) + MIN_RELEARN_DELAY_MS,
      `实际 +${resolveDue(Rating.Again, { due: new Date(atClock(23, 45)) }, atClock(23, 50), 0).dueMs - atClock(23, 50)}ms`);
    check('跨零点又多于一天：delayMs 留真实时长，labelMs 换成整自然日',
      json(dayAlignDelay(noon, noon + 3 * DAY)) === json({ delayMs: 3 * DAY, labelMs: 3 * DAY, crossDay: true }));
    check('同一天之内的多档时长互不干扰',
      json(dayAlignDelay(noon, noon + 5 * HOUR)) === json({ delayMs: 5 * HOUR, labelMs: 5 * HOUR, crossDay: false }));
  }

  // ---------- 9. 已掌握 ≠ 停排：恢复只认「这次回忆成没成」，不认排期长度 ----------
  {
    const idA = 11, idB = 12;
    await db.words.bulkAdd([mkWord(idA, 'ซ', '庚'), mkWord(idB, 'ฌ', '辛')]);
    await putReviewCard(idA, 20);
    await putReviewCard(idB, 20);
    await race(markMastered(idA, Date.UTC(2026, 0, 1)), 'mark 11');

    const outA = await race(gradeReview(idA, Rating.Good), 'grade mastered A');
    const outB = await race(gradeReview(idB, Rating.Good), 'grade plain B');
    check('已掌握照常进复习流程（评分后仍排到未来）', outA.nextReview > Date.now());
    check('已掌握与未标记的同款卡排出同样间隔', Math.abs(outA.delayMs - outB.delayMs) < 5 * MINUTE,
      `A ${outA.delayMs}ms / B ${outB.delayMs}ms`);
    check('已掌握不会把词变成新词或凭空消失',
      (await race(getNewWordsWithoutReview(), 'pool9')).includes(idA) === false
        && (await race(getReviewState(idA), 'stateA9')) !== undefined);
    check('已掌握 + 良好不会动掌握档案', outA.mastery === 'mastered'
      && (await db.masteries.get(idA)).markedAt === Date.UTC(2026, 0, 1));

    const rowsBefore = await race(db.masteries.count(), 'count9');
    const beforeAgain = Date.now();
    const again = await race(gradeReview(idA, Rating.Again), 'grade 11 again');
    check('已掌握 + 忘记 → 需巩固', again.mastery === 'needs_reinforcement', `实际 ${again.mastery}`);
    check('降级后仍留在掌握档案里（markedAt 不变）',
      (await db.masteries.get(idA)).markedAt === Date.UTC(2026, 0, 1),
      `实际 ${(await db.masteries.get(idA)).markedAt}`);
    check('已掌握忘记同样走 10 分钟短间隔重学',
      again.nextReview >= beforeAgain + WANT_MIN_RELEARN && again.nextReview < beforeAgain + HOUR
        && (await race(getReviewState(idA), 'stateA9b')).relearnCount === 1,
      `实际 +${again.nextReview - beforeAgain}ms`);

    const again2 = await race(gradeReview(idA, Rating.Again), 'grade 11 again 2');
    check('需巩固再忘记维持需巩固（不会自动翻身）', again2.mastery === 'needs_reinforcement', `实际 ${again2.mastery}`);
    check('降级与维持都不新增档案行', (await race(db.masteries.count(), 'count9b')) === rowsBefore,
      `${rowsBefore} → ${await race(db.masteries.count(), 'count9c')}`);

    const hard = await race(gradeReview(idA, Rating.Hard), 'grade 11 hard');
    check('需巩固 + 困难（间隔只有 10 分钟）→ 当场恢复已掌握',
      hard.mastery === 'mastered' && hard.delayMs < DAY, `实际 ${hard.mastery} / +${Math.round(hard.delayMs / MINUTE)}分钟`);
    check('恢复掌握保留原 markedAt，只刷 updatedAt',
      (await db.masteries.get(idA)).markedAt === Date.UTC(2026, 0, 1) && (await db.masteries.get(idA)).updatedAt > 0);
    check('恢复不重建档案：整个流程始终一行', (await race(db.masteries.count(), 'count9d')) === rowsBefore);

    await race(markMastered(idB), 'mark 12');
    const demoteB = await race(gradeReview(idB, Rating.Again), 'grade 12 again');
    const easyB = await race(gradeReview(idB, Rating.Easy), 'grade 12 easy');
    check('需巩固 + 优秀也直接恢复已掌握',
      demoteB.mastery === 'needs_reinforcement' && easyB.mastery === 'mastered',
      json([demoteB.mastery, easyB.mastery]));
    check('恢复之后再忘记又转回需巩固',
      (await race(gradeReview(idB, Rating.Again), 'grade 12 again 2')).mastery === 'needs_reinforcement');
  }

  // ---------- 10. 掌握状态的读写口径 ----------
  {
    check('掌握状态标签三档齐全',
      json(Object.keys(MASTERY_STATUS_LABEL)) === json(['learning', 'mastered', 'needs_reinforcement']));
    check('库里没行的词读作未标记', (await race(masteryStatus(13), 'status 13')) === 'learning');
    check('排期本身不建掌握档案', (await db.masteries.get(1)) === undefined);

    const id = 14;
    await db.words.add(mkWord(id, 'ญ', '壬'));
    check('标记已掌握 → 状态读回 mastered', (await race(toggleMastery(id), 'toggle 14')) === 'mastered');
    check('取消掌握 = 整行删掉，档案里不留 learning 行',
      (await race(toggleMastery(id), 'toggle 14 again')) === 'learning' && (await db.masteries.get(id)) === undefined);

    await race(markMastered(id, Date.UTC(2026, 3, 1)), 'mark 14');
    const first = await db.masteries.get(id);
    check('需巩固降级保留第一次 markedAt，只刷 updatedAt',
      (await race(applyReviewOutcome(id, Rating.Again), 'demote 14')) === 'needs_reinforcement'
        && (await db.masteries.get(id)).markedAt === Date.UTC(2026, 3, 1)
        && (await db.masteries.get(id)).updatedAt >= first.updatedAt);
    check('需巩固再忘记不重复降级',
      (await race(applyReviewOutcome(id, Rating.Again), 'demote again')) === 'needs_reinforcement');
    for (const [grade, label] of [[Rating.Hard, '困难'], [Rating.Good, '良好'], [Rating.Easy, '优秀']]) {
      await race(applyReviewOutcome(id, Rating.Again), `demote ${label}`);
      check(`需巩固 + ${label} → 恢复已掌握`, (await race(applyReviewOutcome(id, grade), `reearn ${label}`)) === 'mastered');
    }
    check('按间隔长度自动恢复的旧常数已删', mastery.REEARN_INTERVAL_MS === undefined);
    check('掌握联动只吃「词 + 档位」，签名里没有间隔参数', applyReviewOutcome.length === 2, `实际 ${applyReviewOutcome.length}`);
    check('已掌握遇到非忘记档不会被重复写行',
      (await race(applyReviewOutcome(id, Rating.Good), 'noop mastered')) === 'mastered'
        && (await db.masteries.get(id)).markedAt === Date.UTC(2026, 3, 1));
    await race(applyReviewOutcome(id, Rating.Again), 're-demote 14');
    check('循环末尾把 14 放回需巩固，后面的批量标记才有确定起点',
      (await masteryStatus(id)) === 'needs_reinforcement');
    check('从没标过的词评分后仍不进档案',
      (await race(applyReviewOutcome(15, Rating.Easy), 'no archive')) === 'learning'
        && (await db.masteries.get(15)) === undefined);

    const ids = [21, 22, 23];
    await db.words.bulkAdd(ids.map((w, i) => mkWord(w, `ด${i}`, `癸${i}`)));
    // 此刻档案里：11 已掌握、14 需巩固、12 需巩固（第 9 节末尾被忘记打回去）。
    // 批量标记把 14 升回已掌握，所以 21/22/23/14 四个算「有变化」，11 不动。
    check('批量标记一次写完整批（含需巩固升级）',
      (await race(markMasteredBulk([...ids, id]), 'bulk mark')) === 4);
    check('已掌握的词重复批量标记不再写行', (await race(markMasteredBulk([...ids, id]), 'bulk mark again')) === 0);
    check('批量标记不覆盖首次 markedAt', (await db.masteries.get(id)).markedAt === Date.UTC(2026, 3, 1));
    const rows = await race(loadMasteries(), 'load all');
    check('整表加载得到全部档案行且没有 learning 占位',
      json([...rows.keys()].sort((a, b) => a - b)) === json([11, 12, 14, 21, 22, 23])
        && [...rows.values()].every(r => r.status !== 'learning'),
      `实际 ${json([...rows.keys()])}`);
    check('已掌握计数按 status 索引统计', (await race(getMasteredCount(), 'mc')) === 5, `实际 ${await race(getMasteredCount(), 'mc2')}`);
    check('需巩固计数与已掌握分开', (await race(getNeedsReinforcementCount(), 'nrc')) === 1, `实际 ${await race(getNeedsReinforcementCount(), 'nrc2')}`);
    check('读全表后按 id 取状态', masteryStatusOf(rows, 21) === 'mastered' && masteryStatusOf(rows, 999) === 'learning');
    await race(clearMastery(14), 'clear 14');
    check('清除一个词不影响别的档案',
      (await db.masteries.get(14)) === undefined && (await db.masteries.get(21)) !== undefined);
  }

  // ---------- 11. 六档历史行 → FSRS 卡：不伪造、不丢弃、不沿用旧参数 ----------
  {
    const now = Date.UTC(2026, 10, 5, 9, 0, 0);
    const legacyDue = now + 3 * DAY;
    const row = migrateReviewRow({
      wordId: 31, difficulty: 7.25, stability: 12.5, reps: 9, lapses: 2,
      lastReview: now - 4 * DAY, nextReview: legacyDue, state: 3,
    }, now);
    check('有历史的旧行到期时刻原样保留', row.row.nextReview === legacyDue, `实际 ${row.row.nextReview}`);
    check('旧 difficulty 不当有效 FSRS 参数用', row.row.difficulty === initialDifficulty(Rating.Good),
      `实际 ${row.row.difficulty}（旧值 7.25）`);
    check('旧 stability 改用观察间隔反推', Math.abs(row.row.stability - daysToStability(7)) < 1e-9,
      `实际 ${row.row.stability}（旧值 12.5）`);
    check('观察间隔 = 上次评分到下次到期（4 天前评分 + 排 3 天 = 7 天档）',
      row.row.elapsedDays === 7 && row.row.scheduledDays === 7, json([row.row.elapsedDays, row.row.scheduledDays]));
    check('旧行的复习次数与遗忘数原样保留（不伪造历史）', row.row.reps === 9 && row.row.lapses === 2);
    check('旧 state（六档档名 3）不被误读成 FSRS 状态', row.row.state === State.Review, `实际 ${row.row.state}`);
    check('换算结果打上版本标记', row.row.fsrsVer === FSRS_REVIEW_VERSION);
    check('非毕业旧行不派生掌握', row.graduated === false);

    const never = migrateReviewRow({
      wordId: 32, difficulty: 5, stability: 99, reps: 20, lapses: 1,
      lastReview: now - 400 * DAY, nextReview: Number.MAX_SAFE_INTEGER, state: 6,
    }, now);
    check('旧「已牢记」哨兵识别得出', isLegacyGraduated(Number.MAX_SAFE_INTEGER) === true);
    check('已牢记换算成 21 天后的复习卡，而不是当天倒回队列',
      never.row.nextReview === now + WANT_GRADUATED_START_DAYS * DAY && never.row.state === State.Review
        && GRADUATED_START_DAYS === WANT_GRADUATED_START_DAYS,
      `实际 +${Math.round((never.row.nextReview - now) / DAY)}天 state=${never.row.state}`);
    check('已牢记派生掌握档案（用户亲手判过）', never.graduated === true);
    check('已牢记的稳定度按新起点算，不沿用它自己的天文数字',
      Math.abs(never.row.stability - daysToStability(WANT_GRADUATED_START_DAYS)) < 1e-9, `实际 ${never.row.stability}`);
    check('毕业词的复习次数不清零（历史还在）', never.row.reps === 20);

    const untouched = migrateReviewRow({
      wordId: 33, difficulty: 4.2, stability: 6.7, reps: 3, lapses: 0,
      lastReview: now - 6 * DAY, nextReview: now + 6 * DAY, state: State.Review,
      elapsedDays: 6, scheduledDays: 6, fsrsVer: FSRS_REVIEW_VERSION,
    }, now);
    check('已是 FSRS 口径的行逐字段原样（升级幂等）',
      json(untouched.row) === json({
        wordId: 33, difficulty: 4.2, stability: 6.7, reps: 3, lapses: 0,
        lastReview: now - 6 * DAY, nextReview: now + 6 * DAY, state: State.Review,
        elapsedDays: 6, scheduledDays: 6, fsrsVer: FSRS_REVIEW_VERSION,
      }), `实际 ${json(untouched.row)}`);
    check('已迁移行再迁移不会二次派生毕业', untouched.graduated === false);

    const brandNew = migrateReviewRow({
      wordId: 34, difficulty: 0, stability: 0, reps: 0, lapses: 0, lastReview: 0,
      nextReview: now - 999 * DAY, state: 1,
    }, now);
    check('没评过分的旧行留在 New 态，到期时刻照旧',
      brandNew.row.state === State.New && brandNew.row.nextReview === now - 999 * DAY,
      json([brandNew.row.state, brandNew.row.nextReview]));

    check('缺 wordId 的脏行返回 null（不造出 NaN 主键）',
      migrateReviewRow({ difficulty: 1, nextReview: now }, now) === null);
    check('对空行调用迁移不报错', migrateReviewRow(null, now) === null && migrateReviewRow(undefined, now) === null);

    // 短间隔重学额度：v2 行原样带过，六档老行与脏值一律不派生。
    const fsrsRow = (extra) => ({
      wordId: 35, difficulty: 4.2, stability: 1.5, reps: 3, lapses: 1,
      lastReview: now - HOUR, nextReview: now + 10 * MINUTE, state: State.Learning,
      elapsedDays: 0, scheduledDays: 0, fsrsVer: FSRS_REVIEW_VERSION, ...extra,
    });
    const withQuota = migrateReviewRow(fsrsRow({ relearnDate: '2026-11-05', relearnCount: 2 }), now);
    check('v2 行的短间隔额度原样保留',
      withQuota.row.relearnDate === '2026-11-05' && withQuota.row.relearnCount === 2,
      json({ d: withQuota.row.relearnDate, c: withQuota.row.relearnCount }));
    const halfQuota = migrateReviewRow(fsrsRow({ relearnDate: '2026-11-05' }), now);
    check('额度只到日期不到次数 → 整对丢掉',
      halfQuota.row.relearnDate === undefined && halfQuota.row.relearnCount === undefined);
    const dirtyQuota = migrateReviewRow(fsrsRow({ relearnDate: '11-05', relearnCount: -3 }), now);
    check('脏额度（日期格式错 / 负数）不进库',
      dirtyQuota.row.relearnDate === undefined && dirtyQuota.row.relearnCount === undefined);
    check('六档老行不派生额度（当天从 0 次重新开始）',
      row.row.relearnCount === undefined && never.row.relearnCount === undefined && brandNew.row.relearnCount === undefined,
      json([row.row.relearnCount, never.row.relearnCount, brandNew.row.relearnCount]));

    const normalized = normalizeReviewRows([
      { wordId: 41, difficulty: 7, stability: 3, reps: 2, lapses: 0, lastReview: now - DAY, nextReview: now + DAY, state: 2 },
      { wordId: 42, difficulty: 3, stability: 20, reps: 8, lapses: 3, lastReview: now - 7 * DAY, nextReview: Number.MAX_SAFE_INTEGER, state: 6 },
      { wordId: 41, difficulty: 7, stability: 3, reps: 2, lapses: 0, lastReview: now - DAY, nextReview: now + 2 * DAY, state: 2 },
      { wordId: 0, nextReview: now },
      null,
      { wordId: 43, nextReview: now + DAY, reps: 1, lastReview: now, stability: 1, difficulty: 5 },
    ], now);
    check('整表归一化：同 wordId 只留一行（后者覆盖）', normalized.rows.length === 3, `实际 ${normalized.rows.length}`);
    check('整表归一化：重复 id 取最后一次的排期',
      normalized.rows.find(r => r.wordId === 41).nextReview === now + 2 * DAY);
    check('整表归一化：异常行计入 skipped', normalized.skipped === 2, `实际 ${normalized.skipped}`);
    check('整表归一化：毕业行报出 id 供掌握档案补写', json(normalized.graduatedIds) === json([42]));
    check('整表归一化之后每行都是 FSRS 口径',
      normalized.rows.every(r => r.fsrsVer === FSRS_REVIEW_VERSION && r.state >= State.New && r.state <= State.Relearning));
    check('归一化再跑一遍结果不变（对 v2 备份幂等）',
      json(normalizeReviewRows(normalized.rows, now).rows) === json(normalized.rows));
    check('非数组入参不炸库',
      json(normalizeReviewRows(undefined, now)) === json({ rows: [], graduatedIds: [], skipped: 0 }));
    check('已有复习数据的旧备份不会被静默清空', normalized.rows.length > 0);

    const quotaRows = normalizeReviewRows([
      { ...fsrsRow({ relearnDate: '2026-11-05', relearnCount: 3 }), wordId: 45 },
    ], now);
    check('整表归一化带着额度走（备份往返不丢）',
      quotaRows.rows[0].relearnDate === '2026-11-05' && quotaRows.rows[0].relearnCount === 3,
      json(quotaRows.rows[0]));
    check('带额度的行归一化两次结果一致',
      json(normalizeReviewRows(quotaRows.rows, now).rows) === json(quotaRows.rows));
  }

  // ---------- 12. 备份里的掌握档案：脏数据过滤 + 老备份缺字段 ----------
  {
    const now = Date.UTC(2026, 10, 5);
    const valid = new Set([51, 52, 53]);
    const clean = sanitizeMasteriesForRestore([
      { wordId: 51, status: 'mastered', markedAt: 1000, updatedAt: 2000 },
      { wordId: 52, status: 'needs_reinforcement', markedAt: 1500, updatedAt: 2500 },
      { wordId: 53, status: 'learning', markedAt: 1, updatedAt: 2 },
      { wordId: 99, status: 'mastered', markedAt: 1, updatedAt: 2 },
      { status: 'mastered', updatedAt: 5 },
      { wordId: 52, status: '随便写的', markedAt: 3, updatedAt: 4 },
      null,
    ], valid, now);
    check('恢复侧只认 mastered / needs_reinforcement',
      json(clean.map(r => [r.wordId, r.status])) === json([[51, 'mastered'], [52, 'needs_reinforcement']]),
      `实际 ${json(clean.map(r => [r.wordId, r.status]))}`);
    check('备份里的 markedAt / updatedAt 原样保留', clean[0].markedAt === 1000 && clean[0].updatedAt === 2000);
    check('状态非法的行被丢掉，不顶掉同 id 的合法行',
      clean[1].markedAt === 1500 && clean[1].updatedAt === 2500, `实际 ${json(clean[1])}`);
    check('指向已删词的档案行不恢复（不留孤儿）', clean.every(r => valid.has(r.wordId)));

    const merged = masteriesForRestore(undefined, new Set([61, 62]), [61], now);
    check('老备份没有 masteries 字段时，毕业词补成已掌握',
      json(merged.map(r => [r.wordId, r.status])) === json([[61, 'mastered']]), `实际 ${json(merged)}`);
    check('毕业词指向已删词时不写进档案',
      json(masteriesForRestore(undefined, new Set([61]), [63], now)) === json([]));
    check('自带档案时以备份为准，毕业派生只补缺',
      json(masteriesForRestore([{ wordId: 61, status: 'needs_reinforcement', markedAt: 7, updatedAt: 8 }],
        new Set([61, 62]), [61, 62], now).map(r => [r.wordId, r.status]).sort((a, b) => a[0] - b[0]))
        === json([[61, 'needs_reinforcement'], [62, 'mastered']]));
    check('脏备份整体退化成空数组而不是抛错',
      json(sanitizeMasteriesForRestore({ nope: 1 }, valid, now)) === json([]));
    check('老备份自带空档案字段时，毕业行照样派生掌握',
      json(masteriesForRestore([], new Set([61]), [61], now).map(r => [r.wordId, r.status])) === json([[61, 'mastered']]));
  }

  // ---------- 13. 页面与样式里不再留着六档/毕业的入口 ----------
  {
    const reviewSrc = readFileSync(new URL('../src/pages/review.ts', import.meta.url), 'utf8');
    const vocabSrc = readFileSync(new URL('../src/pages/vocabulary.ts', import.meta.url), 'utf8');
    const moreSrc = readFileSync(new URL('../src/pages/more.ts', import.meta.url), 'utf8');
    const css = readFileSync(new URL('../src/styles/components.css', import.meta.url), 'utf8');
    check('复习页不再有「已牢记/永不复习/毕业」文案', !/已牢记|永不复习|毕业/.test(reviewSrc));
    check('复习页按钮由四档预览渲染',
      /const previews = await reviewPreviews\(item\.word\.id!\);/.test(reviewSrc) && /preview\.intervalLabel/.test(reviewSrc));
    check('复习页评分统一走 gradeReview，没有第二条排期路径',
      /await gradeReview\(item\.word\.id!, grade\);/.test(reviewSrc));
    check('忘记仍只走一档判定（错题本入口）',
      /if \(grade === Rating\.Again\) \{[\s\S]{0,400}?await addErrorRecord\(/.test(reviewSrc));
    check('复习页把「已掌握照常复习」写进规则', /在词库里标过「已掌握」的词照常复习/.test(reviewSrc));
    check('规则框写清 10 分钟步长与当天 3 次上限',
      /10 分钟步长重学，同一个词当天最多 3 次/.test(reviewSrc) && /用完就推到明天/.test(reviewSrc));
    check('规则框写了需巩固的恢复口径', /任一档回忆成功就回到「已掌握」/.test(reviewSrc));
    check('复习页统计卡的第三格是已掌握', /id="stat-mastered"/.test(reviewSrc) && /getMasteredCount/.test(reviewSrc));

    const dbReviewSrc = codeOnly(readFileSync(new URL('../src/db/review.ts', import.meta.url), 'utf8'));
    const masterySrc = codeOnly(readFileSync(new URL('../src/db/mastery.ts', import.meta.url), 'utf8'));
    const fsrsSrc = codeOnly(readFileSync(new URL('../src/db/fsrs.ts', import.meta.url), 'utf8'));
    check('评分与预览共用同一个额度入口',
      /shortRelearnUsed\(existing, now\)/.test(dbReviewSrc) && /shortRelearnUsed\(row, now\)/.test(dbReviewSrc));
    check('到期时刻只有 resolveDue 一条落地路径',
      /resolveDue\(grade, scheduled, now, usedToday\)/.test(dbReviewSrc) && /resolveDue\(spec\.grade, scheduled, now, relearnsToday\)/.test(dbReviewSrc));
    check('预览与评分共用自然日口径（按钮和真实排期不会各念各的）',
      /intervalLabel: formatDueLabel\(dayAlignDelay\(now, nextReview\)\)/.test(dbReviewSrc)
        && /const aligned = dayAlignDelay\(now, dueMs\)/.test(dbReviewSrc)
        && /intervalLabel: formatDueLabel\(aligned\)/.test(dbReviewSrc),
      `实际 ${(dbReviewSrc.match(/formatDueLabel\([^)]*\)/g) || []).join(' | ')}`);
    check('读数入口只认摊平后的时长，不吃裸毫秒数',
      /function formatDueLabel\(aligned: AlignedDelay\)/.test(dbReviewSrc) && !/function formatDueLabel\(delayMs: number\)/.test(dbReviewSrc));
    check('掌握层完全不读排期字段（不看 nextReview / 间隔长度）',
      !/nextReview|dueMs|delayMs|stability|difficulty/.test(masterySrc),
      (masterySrc.match(/nextReview|dueMs|delayMs|stability|difficulty/g) || []).join(','));
    check('掌握层不再引用任何按天恢复的门槛', !/REEARN|7 \* DAY|WEEK/.test(masterySrc));
    check('重学兜底只改 due，不写卡片状态', !/\.state\s*=|stability\s*=|difficulty\s*=/.test(fsrsSrc.split('export function resolveDue')[1] || ''));
    check('备份导出整表带上排期行（额度跟着走）',
      /reviewStates: await db\.reviewStates\.toArray\(\)/.test(moreSrc));
    check('词库页掌握筛选与标记是唯一入口',
      /id="mastery-filters"/.test(vocabSrc) && /#btn-bulk-master/.test(vocabSrc) && /masteryBadgeHtml/.test(vocabSrc));
    check('词库页取消掌握只删档案、不碰排期',
      /将取消 \$\{ids\.length\} 个词的「已掌握」标记，复习排期不受影响/.test(vocabSrc));
    check('备份导出带上掌握档案并升版本号',
      /version: 2,/.test(moreSrc) && /masteries: await db\.masteries\.toArray\(\)/.test(moreSrc));
    check('恢复走迁移 + 掌握合并，且缺字段不清空档案',
      /normalizeReviewRows\(data\.reviewStates, now\)/.test(moreSrc) && /masteriesForRestore\(/.test(moreSrc)
        && /if \(hasMasteryField\) await db\.masteries\.clear\(\);/.test(moreSrc));
    check('样式表里旧毕业/五六档按钮规则已删净',
      !/graduated-toggle|#graduated-panel|\.graduated-empty|fsrs-btn-learned|fsrs-btn-mastered/.test(css));
    check('评分按钮改成四列一排', /grid-template-columns: repeat\(4, 1fr\)/.test(css));
    check('掌握角标有自己的配色', /\.mastery-mastered/.test(css) && /\.mastery-needs_reinforcement/.test(css));
  }

  // ---------- 14. 备份往返：额度、掌握档案、FSRS 卡片一起过一遍导出 / 恢复 ----------
  {
    const id = 55;
    await race(db.words.add(mkWord(id, 'ตก', '甲乙')), 'add 55');
    await race(initNewWordReview(id), 'init 55');
    await race(markMastered(id, Date.UTC(2026, 5, 1)), 'mark 55');
    for (let i = 0; i < WANT_SHORT_AGAIN_MAX; i++) await race(gradeReview(id, Rating.Again), `55 again ${i + 1}`);
    const liveRow = await race(getReviewState(id), 'state55');
    const liveMastery = await db.masteries.get(id);
    check('备份前额度已用满 3 次', shortRelearnUsed(liveRow, Date.now()) === WANT_SHORT_AGAIN_MAX,
      json({ d: liveRow.relearnDate, c: liveRow.relearnCount }));
    check('备份前已掌握被忘记打回需巩固', liveMastery.status === 'needs_reinforcement', `实际 ${liveMastery.status}`);

    // more.ts 的导出就是整表 toArray，恢复侧走 normalizeReviewRows + masteriesForRestore，这里照抄这条路径。
    const backup = {
      words: await db.words.toArray(),
      reviewStates: await db.reviewStates.toArray(),
      masteries: await db.masteries.toArray(),
    };
    await race(db.reviewStates.clear(), 'clear states');
    await race(db.masteries.clear(), 'clear masteries');
    check('清空后本地确实没有这台词的排期与档案（模拟换机）',
      (await db.reviewStates.get(id)) === undefined && (await db.masteries.get(id)) === undefined);

    const valid = new Set(backup.words.map(w => w.id));
    const reviews = normalizeReviewRows(backup.reviewStates, Date.now());
    const masteryRows = masteriesForRestore(backup.masteries, valid, reviews.graduatedIds, Date.now());
    await race(db.reviewStates.bulkPut(reviews.rows), 'restore states');
    await race(db.masteries.bulkPut(masteryRows), 'restore masteries');

    const backRow = await race(getReviewState(id), 'state55back');
    check('恢复后排期行逐字段等于备份（额度 / FSRS 参数一个不丢）',
      json(backRow) === json(liveRow), `备份 ${json(liveRow)}\n恢复 ${json(backRow)}`);
    const backMastery = await db.masteries.get(id);
    check('恢复后掌握状态与 markedAt 一字不差',
      backMastery.status === 'needs_reinforcement' && backMastery.markedAt === liveMastery.markedAt,
      json(backMastery));
    const after = await race(gradeReview(id, Rating.Again), '55 again after restore');
    check('恢复之后第一次忘记直接排到次日（额度确实跟着回来了）',
      todayStr(after.nextReview) !== todayStr(), `实际 +${Math.round((after.nextReview - Date.now()) / MINUTE)}分钟`);
    check('恢复不造出重复档案', (await db.masteries.count()) === masteryRows.length, `实际 ${await db.masteries.count()}`);
    check('恢复后的词不算新词（排期行在）', (await race(getNewWordsWithoutReview(), 'pool14')).includes(id) === false);
  }

  // ---------- 15. 跨零点：把时钟拨到 23:50 / 12:00 走一遍真实评分链路 ----------
  {
    const id = 91;
    await race(db.words.add(mkWord(id, 'ล', '癸')), 'add 91');
    const realNow = Date.now;
    const clockOf = (h, m) => {
      const d = new Date();
      d.setHours(h, m, 0, 0);
      return d.getTime();
    };
    let tick = clockOf(23, 50);
    Date.now = () => tick;
    try {
      await race(initNewWordReview(id), 'init 91');
      const outA = await race(gradeReview(id, Rating.Again), '91 again 23:50');
      const rowA = await race(getReviewState(id), 'state91a');
      check('23:50 的 10 分钟短步确实跨到次日零点',
        rowA.nextReview === nextLocalDayStartMs(rowA.lastReview) && todayStr(rowA.nextReview) !== todayStr(rowA.lastReview),
        `实际 ${new Date(rowA.nextReview).toString()}`);
      check('跨零点的按钮写「明天」而不是「10分钟」', outA.intervalLabel === '明天', `实际 ${outA.intervalLabel}`);
      check('只是读数换了说法，排期仍是 10 分钟步长',
        rowA.nextReview - rowA.lastReview === MIN_RELEARN_DELAY_MS && outA.delayMs === MIN_RELEARN_DELAY_MS,
        `实际 ${rowA.nextReview - rowA.lastReview}ms`);
      check('23:50 这一次照样占掉一个短间隔名额', rowA.relearnCount === 1, `实际 ${rowA.relearnCount}`);
      const pvA = await race(reviewPreviews(id), 'previews 91a');
      check('同一冻结时刻下预览与评分排到同一秒、念同一个词',
        pvA[0].dueMs === outA.nextReview && pvA[0].intervalLabel === outA.intervalLabel,
        json([pvA[0].dueMs, outA.nextReview, pvA[0].intervalLabel]));

      // 额度用满：同一条路径，落点还是那个零点，读数不变。
      await race(db.reviewStates.update(id, { relearnCount: WANT_SHORT_AGAIN_MAX }), 'cap 91@23:50');
      const outB = await race(gradeReview(id, Rating.Again), '91 capped 23:50');
      const rowB = await race(getReviewState(id), 'state91b');
      check('23:50 用完额度后仍然排到次日零点',
        rowB.nextReview === nextLocalDayStartMs(rowB.lastReview) && rowB.relearnCount === WANT_SHORT_AGAIN_MAX,
        json({ due: new Date(rowB.nextReview).toString(), c: rowB.relearnCount }));
      check('用完额度的按钮也不谎报时长', outB.intervalLabel === '明天', `实际 ${outB.intervalLabel}`);

      // 对照：中午离零点还有一天，短步不跨天，读数保持时长；同样的零点落点则念「明天」。
      tick = clockOf(12, 0);
      await race(db.reviewStates.update(id, { relearnCount: 0 }), 'reset quota 91');
      const pvNoon = await race(reviewPreviews(id), 'previews 91 noon');
      check('中午预览：没跨零点的短步仍写「10分钟」',
        pvNoon[0].dueMs === tick + MIN_RELEARN_DELAY_MS && pvNoon[0].intervalLabel === '10分钟',
        `实际 ${pvNoon[0].intervalLabel} / +${pvNoon[0].delayMs}ms`);
      const dueNoon = nextLocalDayStartMs(tick);
      check('中午到次日零点不足一天，念「明天」而不是「12小时」',
        dueNoon - tick > 0 && dueNoon - tick < DAY && formatDueLabel(dayAlignDelay(tick, dueNoon)) === '明天',
        `实际 ${formatDueLabel(dayAlignDelay(tick, dueNoon))} / +${dueNoon - tick}ms`);
      await race(db.reviewStates.update(id, { relearnCount: WANT_SHORT_AGAIN_MAX }), 'cap 91@noon');
      const outC = await race(gradeReview(id, Rating.Again), '91 capped noon');
      const rowC = await race(getReviewState(id), 'state91c');
      check('中午用完额度排到零点，按钮写「明天」且日期真的变了',
        outC.intervalLabel === '明天' && todayStr(rowC.nextReview) !== todayStr(rowC.lastReview),
        `实际 ${outC.intervalLabel} / ${new Date(rowC.nextReview).toString()}`);
      // 库里的 nextReview 反推出来的读数必须与返回值一字不差——预览与真实排期同源。
      check('库里的 nextReview 反推读数 = 评分返回读数',
        formatDueLabel(dayAlignDelay(rowC.lastReview, rowC.nextReview)) === outC.intervalLabel,
        json([formatDueLabel(dayAlignDelay(rowC.lastReview, rowC.nextReview)), outC.intervalLabel]));
    } finally {
      Date.now = realNow;
    }
    check('测试时钟已还原', Math.abs(Date.now() - realNow()) < 5_000, `实际 ${new Date().toString()}`);
  }

  return { count: results.length, failed };
}

const summary = await main();
const pass = summary.count - summary.failed;
for (const r of results) if (!r.ok) console.log(`FAIL  ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
console.log(`\n复习 FSRS 迁移回归：共 ${summary.count} 项，通过 ${pass} 项，失败 ${summary.failed} 项`);
if (summary.failed > 0) process.exit(1);
console.log('全部通过 ✓');
