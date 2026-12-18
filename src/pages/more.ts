import { createElement, escapeHtml } from '../lib/utils';
import { navigateTo } from '../router';
import { getProgressSummary } from '../db/progress';
import { getWordCount, exportWordsToCSV, downloadCSV, getAllWords } from '../db/vocabulary';
import { showImportModal } from './vocabulary';
import { getStubbornCount } from '../db/errors';
import { getSetting, setSetting, db, normalizeStubbornMastered } from '../db/index';
import { encodeClipsForBackup, decodeClipsForRestore } from '../db/voiceClips';
import { sanitizeSpeedStatusesForRestore } from '../db/speedStatus';
import { normalizeReviewRows } from '../db/migrate';
import { masteriesForRestore } from '../db/mastery';
import { showSuccess, showError } from '../components/toast';

export async function renderMorePage(container: HTMLElement): Promise<void> {
  // Re-run after a CSV import to refresh the counters.
  container.innerHTML = '';

  const header = createElement('div', { className: 'page-header' });
  header.innerHTML = `<h1>我的</h1>`;
  container.appendChild(header);

  const content = createElement('div', { className: 'page-content' });
  container.appendChild(content);

  const [summary, wordCount, stubbornCount] = await Promise.all([
    getProgressSummary(),
    getWordCount(),
    getStubbornCount(),
  ]);

  content.innerHTML = `
    <div class="section animate-fade-in">
      <div class="card" style="text-align:center; padding:20px; background:linear-gradient(135deg, var(--orange-100), var(--orange-200)); border-color:var(--orange-300);">
        <div style="font-size:2rem; font-weight:700; color:var(--orange-500);">${summary.streakDays}</div>
        <div style="font-size:0.85rem; color:var(--text-secondary); margin-top:4px;">连续打卡天数</div>
        <div style="display:flex; justify-content:center; gap:24px; margin-top:12px; font-size:0.8rem; color:var(--text-secondary);">
          <span>词汇 ${wordCount}</span>
          <span>复习 ${summary.totalReviews}</span>
          <span>顽固词 ${stubbornCount}</span>
        </div>
      </div>
    </div>

    <div class="section animate-fade-in" style="animation-delay:0.05s;">
      <div class="section-title"><span class="emoji">📊</span> 学习数据</div>
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="list-item" data-nav="/progress" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">学习进度</div>
            <div class="list-item-subtitle">统计图表与成就</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/error-book" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">错词本</div>
            <div class="list-item-subtitle">今日错词与顽固词</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/reference" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">参考词库</div>
            <div class="list-item-subtitle">搜索参考词，加入学习</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
      </div>
    </div>

    <div class="section animate-fade-in" style="animation-delay:0.1s;">
      <div class="section-title"><span class="emoji">📖</span> 学习工具</div>
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="list-item" data-nav="/tone-training" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">声调规则训练</div>
            <div class="list-item-subtitle">看泰文选声调，展示推导步骤</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/consonants" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">辅音分类</div>
            <div class="list-item-subtitle">高/中/低辅音卡片与测验</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/spelling" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">拼写读音对照</div>
            <div class="list-item-subtitle">不发音字母、尾辅音转换</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/minimal-pairs" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">易混淆词</div>
            <div class="list-item-subtitle">形近词对比练习</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
        <div class="list-item" data-nav="/colloquial" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">口语吞音笔记</div>
            <div class="list-item-subtitle">记录口语变形</div>
          </div>
          <span style="color:var(--text-muted);">›</span>
        </div>
      </div>
    </div>

    <div class="section animate-fade-in" style="animation-delay:0.15s;">
      <div class="section-title"><span class="emoji">💾</span> 数据管理</div>
      <div class="card" style="padding:0; overflow:hidden;">
        <div class="list-item" id="btn-export" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">导出词库</div>
            <div class="list-item-subtitle">备份为 CSV 文件</div>
          </div>
        </div>
        <div class="list-item" id="btn-import" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">导入词库</div>
            <div class="list-item-subtitle">粘贴 CSV 批量导入，自动跳过重复</div>
          </div>
        </div>
        <div class="list-item" id="btn-export-all" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">导出全部数据</div>
            <div class="list-item-subtitle">备份所有学习数据 (JSON)</div>
          </div>
        </div>
        <div class="list-item" id="btn-import-all" style="cursor:pointer;">
          <span class="row-icon-dot"></span>
          <div class="list-item-content">
            <div class="list-item-title">恢复全部数据</div>
            <div class="list-item-subtitle">从 JSON 备份恢复</div>
          </div>
        </div>
      </div>
    </div>

    <div class="section animate-fade-in" style="animation-delay:0.2s;">
      <div class="section-title"><span class="emoji">⚙️</span> 设置</div>
      <div class="card">
        <div class="input-group" style="margin-bottom:0;">
          <label class="input-label">顽固词阈值（累计错误次数）</label>
          <select class="select" id="stubborn-threshold">
            <option value="2">2 次</option>
            <option value="3">3 次</option>
            <option value="5">5 次</option>
            <option value="7">7 次</option>
          </select>
        </div>
      </div>
    </div>

    <div style="text-align:center; padding:24px 0; color:var(--text-muted); font-size:0.75rem;">
      萨瓦迪卡 · 泰语学习 v2.0
    </div>
  `;

  const threshold = await getSetting('stubbornThreshold', '3');
  const thresholdSelect = content.querySelector('#stubborn-threshold') as HTMLSelectElement;
  thresholdSelect.value = threshold;
  thresholdSelect.addEventListener('change', async () => {
    await setSetting('stubbornThreshold', thresholdSelect.value);
    showSuccess('设置已保存');
  });

  content.querySelectorAll('[data-nav]').forEach(el => {
    el.addEventListener('click', () => {
      const route = el.getAttribute('data-nav');
      if (route) navigateTo(route);
    });
  });

  content.querySelector('#btn-export')!.addEventListener('click', async () => {
    const words = await getAllWords();
    if (words.length === 0) { showError('词库为空'); return; }
    const csv = exportWordsToCSV(words);
    downloadCSV(csv, `thai-vocab-${new Date().toISOString().slice(0, 10)}.csv`);
    showSuccess('导出成功');
  });

  content.querySelector('#btn-import')!.addEventListener('click', () => {
    showImportModal(() => renderMorePage(container));
  });

  content.querySelector('#btn-export-all')!.addEventListener('click', async () => {
    const data = {
      version: 2,
      exportedAt: new Date().toISOString(),
      words: await db.words.toArray(),
      reviewStates: await db.reviewStates.toArray(),
      errorRecords: await db.errorRecords.toArray(),
      stubbornWords: await db.stubbornWords.toArray(),
      dailyStats: await db.dailyStats.toArray(),
      grammarPoints: await db.grammarPoints.toArray(),
      colloquialNotes: await db.colloquialNotes.toArray(),
      minimalPairGroups: await db.minimalPairGroups.toArray(),
      referenceWords: await db.referenceWords.toArray(),
      settings: await db.settings.toArray(),
      // Blob 进不了 JSON，这里转 base64；恢复侧对应 decodeClipsForRestore。
      voiceClips: await encodeClipsForBackup(),
      // 速刷的长期认识状态：纯 JSON 字段，直接整表导出，恢复侧对应 sanitizeSpeedStatusesForRestore。
      speedStatuses: await db.speedStatuses.toArray(),
      // 掌握档案独立于排期整表导出：恢复侧对应 masteriesForRestore。
      masteries: await db.masteries.toArray(),
    };
    const json = JSON.stringify(data, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `thai-learn-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showSuccess('全部数据已导出');
  });

  content.querySelector('#btn-import-all')!.addEventListener('click', () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const data = JSON.parse(text);
        if (!data.version || !data.words) {
          showError('无效的备份文件');
          return;
        }
        const clips = decodeClipsForRestore(data.voiceClips);
        const now = Date.now();
        // 速刷状态按 wordId 存，所以过滤用的 id 集合取自这份备份自己的单词表：
        // 老备份没有这个字段就是空数组，指向已删词或格式异常的记录在 sanitize 里被丢掉。
        const validWordIds = new Set<number>((data.words as { id?: number }[])
          .filter(word => typeof word?.id === 'number')
          .map(word => word.id as number));
        // 排期一律过一遍迁移函数：v2 备份字段原样，六档时代的老备份（含「永不复习」哨兵）
        // 换成保守的 FSRS 卡，被旧版当成已牢记的词另外补进掌握档案。
        const reviews = normalizeReviewRows(data.reviewStates, now);
        // 备份自带掌握档案才整表覆盖；老备份缺这个字段时只合并写入派生行，
        // 绝不因为「文件里没写」就把用户后来标过的掌握状态清空。
        const hasMasteryField = Array.isArray(data.masteries);
        const masteryRows = masteriesForRestore(data.masteries, validWordIds, reviews.graduatedIds, now);
        const statuses = sanitizeSpeedStatusesForRestore(data.speedStatuses, validWordIds);
        const skipped = (Array.isArray(data.speedStatuses) ? data.speedStatuses.length : 0) - statuses.length;
        const statusNote = statuses.length > 0
          ? `，以及 ${statuses.length} 条速刷认识状态${skipped > 0 ? `（跳过 ${skipped} 条无效记录）` : ''}`
          : '';
        const masteryNote = masteryRows.length > 0 ? `，${masteryRows.length} 条掌握标记` : '';
        const reviewNote = reviews.skipped > 0 ? `（跳过 ${reviews.skipped} 条无效排期）` : '';
        if (!confirm(`将恢复 ${data.words.length} 个单词和所有学习数据${reviewNote}${masteryNote}${statusNote}。当前数据将被覆盖，确定继续？`)) return;
        await db.transaction('rw', [db.words, db.reviewStates, db.errorRecords, db.stubbornWords, db.dailyStats, db.grammarPoints, db.colloquialNotes, db.minimalPairGroups, db.referenceWords, db.settings, db.voiceClips, db.speedStatuses, db.masteries], async () => {
          await db.words.clear();
          await db.reviewStates.clear();
          await db.errorRecords.clear();
          await db.stubbornWords.clear();
          await db.dailyStats.clear();
          await db.grammarPoints.clear();
          await db.colloquialNotes.clear();
          await db.minimalPairGroups.clear();
          await db.referenceWords.clear();
          await db.settings.clear();
          if (data.words.length) await db.words.bulkAdd(data.words);
          if (reviews.rows.length) await db.reviewStates.bulkPut(reviews.rows);
          if (data.errorRecords?.length) await db.errorRecords.bulkAdd(data.errorRecords);
          if (data.stubbornWords?.length) await db.stubbornWords.bulkAdd(data.stubbornWords.map((s: Record<string, unknown>) => ({ ...s, mastered: normalizeStubbornMastered(s.mastered) })));
          if (data.dailyStats?.length) await db.dailyStats.bulkAdd(data.dailyStats);
          if (data.grammarPoints?.length) await db.grammarPoints.bulkAdd(data.grammarPoints);
          if (data.colloquialNotes?.length) await db.colloquialNotes.bulkAdd(data.colloquialNotes);
          if (data.minimalPairGroups?.length) await db.minimalPairGroups.bulkAdd(data.minimalPairGroups);
          if (data.referenceWords?.length) await db.referenceWords.bulkAdd(data.referenceWords);
          if (data.settings?.length) await db.settings.bulkAdd(data.settings);
          // 老备份没这个字段就完全不碰录音表；带录音时按 id 覆盖而不整表清空，
          // 免得恢复旧备份把之后新录的片段一起清掉。跟读界面已下线，这里只保数据不外露。
          if (clips.length) await db.voiceClips.bulkPut(clips);
          // 速刷状态同样按主键（wordId）覆盖，不整表清空：这套判定独立于排期，
          // 恢复流程里除它自己的表以外一个字段都不该动。
          if (statuses.length) await db.speedStatuses.bulkPut(statuses);
          if (hasMasteryField) await db.masteries.clear();
          if (masteryRows.length) await db.masteries.bulkPut(masteryRows);
        });
        const restoredNotes: string[] = [];
        if (masteryRows.length > 0) restoredNotes.push('掌握状态');
        if (statuses.length > 0) restoredNotes.push('速刷状态');
        showSuccess(restoredNotes.length > 0 ? `数据恢复成功（含${restoredNotes.join('与')}）` : '数据恢复成功');
        setTimeout(() => window.location.reload(), 1000);
      } catch (e) {
        showError('恢复失败：文件格式错误');
      }
    });
    input.click();
  });
}
