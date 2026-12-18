import { escapeHtml, toneTagsHtml } from '../lib/utils';
import { getWord, type Word } from '../db/vocabulary';
import { bindSpeakButton, speakButtonHtml } from './card-speak';
import { MASTERY_STATUS_LABEL, masteryActionLabel } from '../db/mastery';
import type { MasteryStatus } from '../db/index';

export interface WordDetailOptions {
  extraHtml?: string;
  onEdit?: (word: Word) => void;
  /** 传了才渲染掌握切换按钮：目前只有词库页有掌握入口，别的页面保持原样 */
  mastery?: { status: MasteryStatus; onToggle: (word: Word) => void };
}

function row(label: string, valueHtml: string): string {
  return `
    <div class="detail-row">
      <div class="detail-label">${escapeHtml(label)}</div>
      <div class="detail-value">${valueHtml}</div>
    </div>
  `;
}

function empty(text: string): string {
  return `<span class="detail-empty">${escapeHtml(text)}</span>`;
}

// 词库卡片上的掌握角标。没标过的词不渲染——给整库挂一排「未标记」只是噪声。
export function masteryBadgeHtml(status: MasteryStatus): string {
  if (status === 'learning') return '';
  return `<span class="tag mastery-tag mastery-${status}">${escapeHtml(MASTERY_STATUS_LABEL[status])}</span>`;
}

function buildBody(word: Word, opts: WordDetailOptions): string {
  const roman = (word.romanization ?? '').trim();
  const tone = toneTagsHtml(word.toneMark, true);
  const pos = (word.pos ?? '').trim();
  const example = (word.example ?? '').trim();
  const exampleRoman = (word.exampleRoman ?? '').trim();
  const exampleMeaning = (word.exampleMeaning ?? '').trim();
  const note = (word.note ?? '').trim();
  const tags = Array.isArray(word.tags) ? word.tags.filter(Boolean) : [];

  const exampleBlock = example
    ? `
      <div class="detail-example">
        <div class="detail-example-thai">${escapeHtml(example)}</div>
        ${exampleRoman ? `<div class="detail-example-roman">${escapeHtml(exampleRoman)}</div>` : ''}
        ${exampleMeaning ? `<div class="detail-example-cn">${escapeHtml(exampleMeaning)}</div>` : ''}
      </div>
    `
    : empty('暂无例句');

  return `
    <div class="detail-head">
      <div class="detail-head-main">
        <div class="detail-thai">${escapeHtml(word.thai)}</div>
        <div class="detail-meaning">${escapeHtml(word.meaning)}</div>
      </div>
      ${speakButtonHtml()}
    </div>

    ${row('罗马音', roman ? `<span class="detail-roman">${escapeHtml(roman)}</span>` : empty('未填写，可在编辑中补充'))}

    ${row('声调', tone || empty('未标注'))}

    ${row('词性', pos ? `<span class="chip">${escapeHtml(pos)}</span>` : empty('未填写'))}

    ${row('例句', exampleBlock)}

    ${row('备注', note ? escapeHtml(note) : empty('无'))}

    ${row('标签', tags.length
      ? tags.map(t => `<span class="chip">${escapeHtml(t)}</span>`).join(' ')
      : empty('无'))}

    ${opts.onEdit ? `<button class="btn btn-secondary btn-block" id="btn-detail-edit" style="margin-top:16px;">编辑该单词</button>` : ''}

    ${opts.mastery ? `<button class="btn ${opts.mastery.status === 'mastered' ? 'btn-outline' : 'btn-success'} btn-block" id="btn-detail-mastery" ${opts.onEdit ? 'style="margin-top:12px;"' : 'style="margin-top:16px;"'}>${masteryActionLabel(opts.mastery.status)}</button>` : ''}

    ${opts.extraHtml ? `<div class="detail-extra">${opts.extraHtml}</div>` : ''}
  `;
}

export function showWordDetail(word: Word, opts: WordDetailOptions = {}): void {
  const previous = document.querySelector('.sheet-overlay');
  if (previous) previous.remove();

  const overlay = document.createElement('div');
  overlay.className = 'sheet-overlay';
  overlay.innerHTML = `
    <div class="sheet" role="dialog" aria-modal="true" aria-label="单词详情">
      <div class="sheet-header">
        <div class="sheet-handle"></div>
        <h2>单词详情</h2>
        <button class="modal-close" aria-label="关闭">&times;</button>
      </div>
      <div class="sheet-body">${buildBody(word, opts)}</div>
    </div>
  `;
  document.body.appendChild(overlay);

  const close = () => {
    overlay.classList.add('closing');
    setTimeout(() => overlay.remove(), 180);
  };

  overlay.querySelector('.modal-close')!.addEventListener('click', close);
  overlay.addEventListener('click', e => { if (e.target === overlay) close(); });

  bindSpeakButton(overlay, word.thai);

  overlay.querySelector('#btn-detail-edit')?.addEventListener('click', () => {
    close();
    opts.onEdit?.(word);
  });

  overlay.querySelector('#btn-detail-mastery')?.addEventListener('click', () => {
    opts.mastery?.onToggle(word);
  });
}

export async function showWordDetailById(
  wordId: number,
  opts: WordDetailOptions = {}
): Promise<boolean> {
  if (!wordId || wordId <= 0) return false;
  const word = await getWord(wordId);
  if (!word) return false;
  showWordDetail(word, opts);
  return true;
}
