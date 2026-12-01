import { readFileSync } from 'node:fs';
import { createStudyStore } from './study.mjs';
import { databasePath } from './index.mjs';
import { readObsidianVault } from './obsidian-binding.mjs';
import { loadObsidianDraft } from './obsidian-inbox.mjs';

export const name = 'math2-study-tools';
export const inject = ['tools'];

const skills = new Map([
  ['core', 'AGENTS.md'], ['01', '01_错题分析.md'], ['02', '02_数学教学.md'],
  ['03', '03_知识库管理.md'], ['04', '04_掌握度评估.md'], ['05', '05_变式训练.md'],
  ['06', '06_复习计划.md'], ['07', '07_短板诊断.md'], ['08', '08_人设管理.md'],
  ['09', '09_上下文恢复.md'], ['10', '10_迁移与备份.md'], ['11', '11_自我审查.md'],
  ['12', '12_学习规划.md'],
]);

const operations = {
  initialize: '{}',
  save_question: '{statement, chapter, title?, sourceType?, source?, sourceNumber?, pending?, internalSolution?}',
  record_attempt: '{questionId 或 question, sourceKey, answer, result, hints?, diagnostic?, confirmedCause?, seconds?, occurredAt?}',
  record_obsidian_review: '{draftId, token, result, diagnostic, confirmedCause?, next?: {due, minutes, priority?, assignedQuestionId?}}',
  correct_attempt: '{attemptId, reason, result?, diagnostic?, confirmedCause?, occurredAt?}',
  set_coverage: '{chapter, coverage, evidence}',
  set_mastery: '{chapter, target: 知识点/方法/公式名称, level, evidence: [A-ID], note}',
  schedule_review: '{questionId, assignedQuestionId?, due, minutes, priority?, title?, reviewId?}',
  complete_review: '{reviewId, attemptId}',
  save_hint: '{questionId, level}',
  reveal_solution: '{questionId}',
  set_profile: '{examYear?, targetScore?, reviewMinutes?, preferences?, timeZone?}',
  save_note: '{kind, chapter?, title, body}',
};

const str = description => ({ type: 'string', description });
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: value.guidance ?? JSON.stringify(value) }],
};

function argumentsObject(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('工具参数须为对象');
  return args;
}

export function apply(ctx) {
  const file = databasePath();
  const store = createStudyStore(file);
  const obsidianDraft = id => loadObsidianDraft(readObsidianVault(file), id);
  ctx.tools.register({
    name: 'math2_read',
    description: '只读查询学习看板、到期复习、题目、作答记录或教学技能。缺省返回学习概览。',
    parameters: { type: 'object', additionalProperties: false, properties: {
      skill: { ...str('core 或技能编号'), enum: [...skills.keys()] },
      id: str('题目、作答、复习或笔记 ID'),
      chapter: str('按章节筛选，例如 GS01'),
      sourceKey: str('按稳定来源键找回原作答和事务'),
      search: str('按关键词搜索题面、标题、Q-ID、来源或题号'),
      reviewStatus: { ...str('复习任务列表和下一页偏移量'), enum: ['due', 'pending', 'needs_review', 'completed'] },
      offset: { type: 'integer', description: '列表下一页偏移量，默认 0' },
      today: str('查询到期复习时可传截止日期 YYYY-MM-DD，默认为用户时区的今天'),
      operations: { type: 'boolean', description: '返回写入操作的参数及可选值' },
      obsidianDraftId: str('用户提交的 Obsidian 待批改作答 UUID，仅在其要求批改此作答时使用'),
    } },
    output,
    async execute(args) {
      const input = argumentsObject(args);
      if (input.obsidianDraftId !== undefined) {
        const { draft, token } = await obsidianDraft(input.obsidianDraftId);
        return { ...store.readObsidianDraft(draft), token };
      }
      if (input.skill !== undefined) {
        const file = skills.get(input.skill);
        if (!file) throw new Error('未知技能编号');
        const text = readFileSync(new URL(`./guidance/${file}`, import.meta.url), 'utf8');
        return { guidance: `DSH 适配约定：下文的文件路径和 Markdown 写入协议作为参考。实际读写走 math2_read / math2_write，提交状态以本地 SQLite 事务回执为准。\n\n${text}` };
      }
      if (input.operations === true) return {
        operations,
        chapters: 'GS01–GS06、LA01–LA06',
        result: ['wrong', 'unfinished', 'guessed', 'hinted_correct', 'independent_correct', 'unverified'],
        coverage: ['unknown', 'not_started', 'learning', 'learned'],
        sourceType: ['textbook', 'exam', 'generated', 'other'],
        noteKind: ['knowledge', 'method', 'formula', 'relation', 'teaching', 'plan'],
        fieldGuide: {
          sourceNumber: '来源中的题号或小题号（字符串）。只在已核验时填写。',
          occurredAt: '实际作答时间。刚完成可省略。补录用带时区的 ISO 时间或 YYYY-MM-DD；过去日期未知时传 null。更正作答时省略则保留原日期。',
          assignedQuestionId: '复习实际要做的题目编号。安排变式时 questionId 仍为原题，assignedQuestionId 为已保存的变式 Q-ID。',
          complete_review: '使用本任务指定题目在排期后完成的已核验 A-ID。同日补录需确认实际时刻。同一次作答只能用于一个复习任务。',
          record_obsidian_review: '使用 math2_read(obsidianDraftId) 返回的 token。按用户说明的提示使用情况批改，未知时不可判独立正确；未完成或未核验时任务保留。可在同一事务中安排下次复习。',
        },
      };
      if (input.id !== undefined && (typeof input.id !== 'string' || input.id.length > 80)) throw new Error('记录 ID 无效');
      return store.read(input);
    },
  });
  ctx.tools.register({
    name: 'math2_write',
    description: '持久化一项学习变更。使用 math2_read(operations=true) 查看各操作参数。用户要求只讲题或不保存时跳过。返回已回读的事务编号。',
    parameters: { type: 'object', additionalProperties: false, required: ['action', 'data'], properties: {
      action: { ...str('操作'), enum: Object.keys(operations) },
      data: { type: 'object', additionalProperties: true },
      operationId: str('可选稳定请求 ID。恢复或重试同一请求时沿用，后续修订使用新 ID。'),
    } },
    output,
    async execute(args, execution) {
      const input = argumentsObject(args);
      argumentsObject(input.data);
      execution.signal?.throwIfAborted();
      if (input.action === 'record_obsidian_review') {
        const { draftId, token: expectedToken, result, diagnostic, confirmedCause, next } = input.data;
        const { draft, token } = await obsidianDraft(draftId);
        execution.signal?.throwIfAborted();
        if (token !== expectedToken) throw new Error('Obsidian 作答内容已变化，请重新读取后批改');
        const previous = store.readObsidianDraft(draft);
        if (previous.alreadyGraded) return previous.receipt;
        if (typeof diagnostic !== 'string' || !diagnostic.trim()) throw new Error('请填写有作答证据的批改说明');
        return store.change('obsidian-grade:' + draftId, input.action, {
          draft, grade: { result, diagnostic, confirmedCause, next },
        });
      }
      const callId = input.operationId ?? execution.callId;
      if (!callId) throw new Error('缺少可追溯的请求标识');
      return store.change(callId, input.action, input.data);
    },
  });
}
