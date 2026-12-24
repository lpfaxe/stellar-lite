import { VoiceError } from '../../core/voice/store.js';

export const VOICE_TOOL_SPEC = {
  name: 'voice', category: 'voice', categoryLabel: '语音消息', subGroup: 'voice.qq', subLabel: '语音消息',
  overview: 'voice: 把文字发给本地 Edge+RVC Voice Worker，由宿主机通过 SnowLuma record 发给主人私聊（异步任务，有状态与回执）。',
  description: '主人私聊/控制台专用语音发送工具（经 tool_use 按需调用）。action=send 需要 text（纯文本，最多 120 字，自动压成一行）；先创建异步任务，返回 job id，真正的合成/发送由后台 runner 完成。action=list 查看最近任务状态（queued/sent/failed/unknown/expired），action=status 用 id 查一条。只能发到 ownerQQ 的私聊，不能指定群或其他人，不能指定文件/路径/provider。语音是文字回复的补充：仍需按正常方式发送文字；失败不阻断文字，也不要循环重试。',
  actions: ['send', 'list', 'status'],
  example: '{"action":"send","text":"晚安，今天辛苦啦。"}',
  firstUseNotice: '【语音消息】只用主人私聊/控制台、仅发到主人私聊；text 为纯文本≤120字，不得把密钥、私聊、链接或代码放进去。send 返回 queued 只代表已入队，不等于已送达；需要查 message_id/状态用 list 或 status。语音不替代文字；失败回退到文字，不要重复 send。',
  parameters: { type: 'object', properties: {
    action: { type: 'string', enum: ['send', 'list', 'status'], description: 'send/list/status' },
    text: { type: 'string', description: 'action=send 的纯文本，最多 120 字。' },
    id: { type: 'string', description: 'action=status 的任务 id。' },
    includeDone: { type: 'boolean', description: 'list 时是否包含已结束任务；默认只列 queued/sending。' },
    limit: { type: 'integer', description: 'list 返回上限（1-100）。' }
  }, required: ['action'] }
};

export function createVoiceTool({ service } = {}) {
  if (!service) throw new Error('createVoiceTool 需要 VoiceService');
  return async function voiceTool(args = {}, ctx = {}) {
    const act = String(args?.action || '').trim().toLowerCase();
    try {
      if (act === 'send') return Object.assign({ ok: true }, service.enqueue({ text: args.text }, ctx));
      if (act === 'list') return service.list({ includeDone: Boolean(args.includeDone), limit: args.limit }, ctx);
      if (act === 'status') return Object.assign({ ok: true }, service.getJobForOwner(args.id, ctx) || { ok: false, code: 'voice_job_not_found', message: '未找到该语音任务' });
      throw new VoiceError('voice_unknown_action', '未知 voice 动作：' + (act || '(空)') + '（可用 send/list/status）', { status: 400 });
    } catch (err) {
      if (err instanceof VoiceError || (err && typeof err.code === 'string' && typeof err.message === 'string')) return { ok: false, code: String(err.code || 'voice_error'), message: String(err.message) };
      throw err;
    }
  };
}
