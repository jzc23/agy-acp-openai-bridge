// ACP 会话池 v1.1.12：多锚点楼层指纹（兼容 MoM/喵喵电波 minDepth 摘要压缩与去八股正则）+ @Depth 连续 system 世界书抗误判 + hide 滑窗继承
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { AcpClient, DEFAULT_AGY_PATH, isAndroidPlatform, normalizeProxyUrl } from './acp.js';

const PREFERRED_TOOL_TEXT_KEYS = ['response', 'content', 'text', 'output', 'reply', 'story', 'message'];
const OVERSIZED_PARA_LINE_DIFF_CHARS = 3000;
const MAX_DELTA_UNIT_CHUNK_CHARS = 4000;
const MAX_DELTA_TOTAL_CHARS = 20000;
// 复用会话时允许随本轮用户输入附带的尾部固定锚点总字数上限（覆盖卢克之光 231 字 + 尾部格式/CoT 规则，同时避免万字静态块重复刷屏）
const MAX_TAIL_ANCHOR_REPEAT_CHARS = 3500;
// 同一对话最多并存的不同模型底座轨道数（主模型 + 副模型救场各占一轨，互不顶掉缓存，超出自动淘汰最久未用轨）
const MAX_LANES_PER_CHAT = 2;

/**
 * 提取模型底座系列名（剥离思维档位后缀），使同系列调档共用会话，跨底座（如 neon <-> carbon / claude）自动分轨隔离保缓存。
 * @param {string} [model]
 * @returns {string}
 */
export function extractModelFamily(model) {
  const raw = String(model || 'default').trim().toLowerCase() || 'default';
  return raw.replace(/-(?:minimal|low|medium|high|xhigh|max)$/i, '') || raw;
}

function safePathSegment(str) {
  return String(str || 'default').replace(/[^a-z0-9._-]/gi, '_').slice(0, 64) || 'default';
}

function sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function decodeLiteralUnicodeEscapes(text) {
  return String(text || '').replace(/\\u([0-9a-fA-F]{4})/g, (m, hex) => {
    const code = parseInt(hex, 16);
    return code >= 0x20 ? String.fromCharCode(code) : m;
  });
}

/**
 * 归一化段落文本以忽略常见动态时间戳/秒数微变与字面量 `\uXXXX` 解码差异，避免因 `{{time}}` 或码点解码正则把旧设定/楼层误判为新内容。
 * @param {string} text
 */
function normalizeParagraphForFingerprint(text) {
  return decodeLiteralUnicodeEscapes(text)
    .replace(/\b\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?\b/g, '<DATE>')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, '<TIME>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 提取 AI 回复楼层的多锚点指纹集合 `{ coreHash, anchors }`：
 * - 同时索引剥离外围标签后的 `<story>` 纯正文句段指纹，以及剥除 `seeds` 后的 `<meow_FM>` / 摘要块指纹；
 * - 完美兼容喵喵电波（MoM / 砂糖 V4.6）等预设在刚生成（带 `<prologue>`）、浅楼层（`去八股正则` 删词 + 剥序言）、深楼层（`minDepth: 5` 整段删掉 `<story>` 只留 `<meow_FM>` 摘要）三次形态变换下的同一楼层识别，且跨楼层零碰撞。
 * @param {string} text
 * @returns {{ coreHash: string, anchors: string[] }}
 */
function extractFloorAnchors(text) {
  const decoded = decodeLiteralUnicodeEscapes(text);
  const anchors = new Set();

  // 1. 提取 `<meow_FM>` 电波摘要锚点（剥除 `seeds:` 以对齐 MoM `minDepth: 5` 伏笔剔除正则）
  const meowMatch = decoded.match(/<meow_FM\b[^>]*>([\s\S]*?)<\/meow_FM>/i);
  if (meowMatch) {
    const withoutSeeds = meowMatch[1]
      .replace(/seeds[:：][\s\S]*$/i, ' ')
      .replace(/<[^>]{1,200}>/g, ' ');
    const mn = normalizeParagraphForFingerprint(withoutSeeds);
    if (mn.length >= 16) {
      anchors.add(sha256Short(`meow|${mn.slice(0, 240)}`));
      const plotMatch = withoutSeeds.match(/plot[:：]\s*([^\r\n]+)/i);
      const serialMatch = withoutSeeds.match(/serial[:：]\s*([^\s\r\n]+)/i);
      if (plotMatch) {
        const serialTag = serialMatch ? serialMatch[1].trim() : '';
        const plotNorm = normalizeParagraphForFingerprint(plotMatch[1]);
        if (plotNorm.length >= 10) {
          anchors.add(sha256Short(`meowp|${serialTag}|${plotNorm.slice(0, 120)}`));
        }
      }
    }
  }

  // 2. 剥离思维链、序言、小剧场、选项、状态栏、角色表、变量更新、折叠块与代码块，提取纯净叙事核心指纹
  const stripped = decoded
    .replace(/<think(?:ing)?\b[^>]*>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
    .replace(/<thought\b[^>]*>[\s\S]*?<\/thought>/gi, ' ')
    .replace(/<cot\b[^>]*>[\s\S]*?<\/cot>/gi, ' ')
    .replace(/<pro[^>]{0,30}>[\s\S]*?<\/pro[^>]{0,30}>/gi, ' ')
    .replace(/<snow\b[^>]*>[\s\S]*?<\/snow>/gi, ' ')
    .replace(/<branches\b[^>]*>[\s\S]*?<\/branches>/gi, ' ')
    .replace(/<xuan\b[^>]*>[\s\S]*?<\/xuan>/gi, ' ')
    .replace(/<advice\b[^>]*>[\s\S]*?<\/advice>/gi, ' ')
    .replace(/<seeds\b[^>]*>[\s\S]*?<\/seeds>/gi, ' ')
    .replace(/<char_date\b[^>]*>[\s\S]*?<\/char_date>/gi, ' ')
    .replace(/<meow_FM\b[^>]*>[\s\S]*?<\/meow_FM>/gi, ' ')
    .replace(/<内部团建>[\s\S]*?<\/内部团建>/gi, ' ')
    .replace(
      /<(?:状态|动态|StatusBlock|UpdateVariable|finish|disclaimer)\b[^>]*>[\s\S]*?<\/(?:状态|动态|StatusBlock|UpdateVariable|finish|disclaimer)>/gi,
      ' ',
    )
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]{1,200}>/g, ' ');

  const normalized = normalizeParagraphForFingerprint(stripped);
  const basis =
    normalized.length > 0 ? normalized.slice(0, 240) : normalizeParagraphForFingerprint(decoded).slice(0, 240);
  const coreHash = sha256Short(basis);
  anchors.add(coreHash);

  // 3. 从 `<story>` 或纯净正文中抽样首/中/尾代表性长句锚点（抵抗 `去八股正则` 在局部句子删词导致的整段前缀漂移）
  const storyMatch = decoded.match(/<story\b[^>]*>([\s\S]*?)<\/story>/i);
  const proseSource = storyMatch
    ? storyMatch[1]
        .replace(/<(?:xuan|advice|状态|动态)\b[^>]*>[\s\S]*?<\/(?:xuan|advice|状态|动态)>/gi, ' ')
        .replace(
          /^[ \t]*@(?:立绘|章节|地点|场景|背景|登场|退场|离场|人物|情绪|身份|特效|幕字|音乐|BGM|配乐|环境音|背景音|音效|通讯)[^\r\n]*$/gmi,
          ' ',
        )
        .replace(/<[^>]{1,200}>/g, ' ')
    : stripped;
  const sentences = proseSource
    .split(/[。！？!?\r\n]+/)
    .map((s) => normalizeParagraphForFingerprint(s))
    .filter((s) => s.length >= 20 && !s.startsWith('@'));
  if (sentences.length > 0) {
    const picks = new Set([
      sentences[0],
      sentences[Math.floor(sentences.length / 2)],
      sentences[sentences.length - 1],
    ]);
    for (const s of picks) {
      anchors.add(sha256Short(`sent|${s.slice(0, 96)}`));
    }
  }

  return { coreHash, anchors: [...anchors] };
}

function computeCoreNarrativeHash(text) {
  return extractFloorAnchors(text).coreHash;
}

function floorMatchesSet(floor, hashSet) {
  if (!floor || !hashSet || hashSet.size === 0) return false;
  if (Array.isArray(floor.anchors) && floor.anchors.length > 0) {
    return floor.anchors.some((h) => hashSet.has(h));
  }
  return Boolean(floor.coreHash && hashSet.has(floor.coreHash));
}

function anchorsOverlap(anchorsA, anchorsB) {
  if (!Array.isArray(anchorsA) || !Array.isArray(anchorsB) || anchorsA.length === 0 || anchorsB.length === 0) {
    return false;
  }
  return anchorsA.some((h) => anchorsB.includes(h));
}

function splitIntoParagraphs(text) {
  return String(text || '')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length >= 8);
}

/**
 * 若段落是标准 Markdown 表格（含表头、分隔线与数据行），拆分为 `{ headerKey, headerLines, dataRows }`，
 * 使记忆表格/数据库插件（如 st-memory-enhancement）更新单行时仅增量发送「表头 + 新增/变更行」，
 * 避免每轮重复注入整张数千字大表并彻底突破超长单表体积上限。
 * @param {string} para
 * @returns {{ headerKey: string, headerLines: string[], dataRows: string[] } | null}
 */
function parseMarkdownTableParagraph(para) {
  const lines = String(para || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 3) return null;

  const isPipeRow = (line) => line.startsWith('|') && line.endsWith('|') && line.length >= 3;
  const isSeparatorRow = (line) =>
    isPipeRow(line) && /^\|[\s:|-]+\|$/.test(line) && line.includes('-');

  const sepIdx = lines.findIndex(isSeparatorRow);
  if (sepIdx < 1 || sepIdx > 4 || !isPipeRow(lines[sepIdx - 1])) {
    return null;
  }

  const headerLines = lines.slice(0, sepIdx + 1);
  const tailLines = lines.slice(sepIdx + 1);
  const dataRows = tailLines.filter(isPipeRow);
  if (dataRows.length === 0 || tailLines.length - dataRows.length > 1) {
    return null;
  }

  const headerKey = normalizeParagraphForFingerprint(headerLines.join('\n'));
  return { headerKey, headerLines, dataRows };
}

function makeTableRowFingerprint(headerKey, rowLine) {
  return sha256Short(`tblrow|${headerKey}|${normalizeParagraphForFingerprint(rowLine)}`);
}

function makeLineUnitFingerprint(lineUnit) {
  return sha256Short(`ln|${normalizeParagraphForFingerprint(lineUnit)}`);
}

/**
 * 将超长非表格段落按单换行 `\n`（及超长无换行单行硬切块）拆分为细粒度去重单元：
 * - 既能完整提取不用双换行 `\n\n` 分段的万字单条世界书（零截断、零丢失），
 * - 又能避免「数万字合并大预设里仅有 1 行随机宏微变」时把整块旧设定重复刷屏。
 * @param {string} para
 * @returns {string[]}
 */
function splitParagraphIntoLineUnits(para) {
  const rawLines = String(para || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length >= 4);
  const units = [];
  for (const line of rawLines) {
    if (line.length <= MAX_DELTA_UNIT_CHUNK_CHARS) {
      units.push(line);
    } else {
      for (let pos = 0; pos < line.length; pos += MAX_DELTA_UNIT_CHUNK_CHARS) {
        const slice = line.slice(pos, pos + MAX_DELTA_UNIT_CHUNK_CHARS).trim();
        if (slice.length >= 4) units.push(slice);
      }
    }
  }
  return units;
}

/**
 * 为新建/重建会话初始化已知系统设定指纹集合（同时索引段落指纹、Markdown 表格行指纹及中长段落单行指纹）。
 * @param {string[]} systemSegments
 * @returns {Set<string>}
 */
function buildInitialKnownParagraphHashes(systemSegments) {
  const known = new Set();
  for (const seg of systemSegments || []) {
    for (const para of splitIntoParagraphs(seg)) {
      known.add(sha256Short(normalizeParagraphForFingerprint(para)));
      const table = parseMarkdownTableParagraph(para);
      if (table) {
        for (const row of table.dataRows) {
          known.add(makeTableRowFingerprint(table.headerKey, row));
        }
      } else if (para.length >= 400) {
        for (const unit of splitParagraphIntoLineUnits(para)) {
          known.add(makeLineUnitFingerprint(unit));
        }
      }
    }
  }
  return known;
}

function longestCommonPrefixLength(a, b) {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) {
    i++;
  }
  return i;
}

/**
 * 将 OpenAI 消息中的 content（字符串、富文本数组、或输出封装型 tool_calls 参数）统一提取为纯文本。
 * @param {unknown} content
 * @param {Array<any>} [toolCalls]
 * @returns {string}
 */
export function extractTextContent(content, toolCalls = undefined) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type === 'text' && typeof part.text === 'string') {
          return part.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (content !== null && content !== undefined) {
    text = String(content);
  }

  if (text.trim()) {
    return text;
  }

  if (Array.isArray(toolCalls) && toolCalls.length > 0) {
    const extracted = [];
    for (const tc of toolCalls) {
      const rawArgs = tc?.function?.arguments;
      if (typeof rawArgs !== 'string' || !rawArgs.trim()) continue;
      try {
        const parsed = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          let found = '';
          for (const key of PREFERRED_TOOL_TEXT_KEYS) {
            if (typeof parsed[key] === 'string' && parsed[key].trim()) {
              found = parsed[key];
              break;
            }
          }
          if (!found) {
            const stringVals = Object.values(parsed).filter((v) => typeof v === 'string' && v.trim());
            if (stringVals.length === 1) {
              found = stringVals[0];
            }
          }
          if (found) extracted.push(found);
        }
      } catch {
        // ignore
      }
    }
    if (extracted.length > 0) {
      return extracted.join('\n');
    }
  }

  return text;
}

/**
 * 判断从 `startIdx` 开始是否紧跟着主预设 Pre-History `system` 块（>= 2 条连续 system 或单条 >= 1200 字 system）。
 * 用于识别前置预设里的引导型 user/assistant（如砂糖 V4.0 的 ToolCall 引导、Izumi 的前置指南、三人逆行/浪潮的前置回应）。
 */
function hasPreHistorySystemClusterAt(items, startIdx) {
  if (startIdx >= items.length || items[startIdx].role !== 'system') return false;
  let count = 0;
  let chars = 0;
  for (let k = startIdx; k < items.length && items[k].role === 'system'; k++) {
    count += 1;
    chars += items[k].text.length;
    if ((count >= 2 && chars >= 300) || chars >= 1200) return true;
  }
  return false;
}

/**
 * 定位真实聊天记录 `chatHistory` 的起始下标（跳过前置预设区的 system 以及前置 user/assistant 引导块）。
 * @param {Array<{role: string, text: string}>} items
 * @returns {number}
 */
function findChatStartIndex(items) {
  let sysCharsSeen = 0;
  let nonSysSeen = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.role === 'system') {
      sysCharsSeen += item.text.length;
      continue;
    }
    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    // 仅在尚未跨过主预设块（前部 system 累计 < 2500 字且非 system 块 < 3 条）时检测是否为前置预设引导消息
    if (sysCharsSeen < 2500 && nonSysSeen < 3) {
      if (hasPreHistorySystemClusterAt(items, i + 1)) {
        nonSysSeen += 1;
        continue;
      }
      // 兼容 Izumi 等在最顶部放置 [assistant(接), user(指南)] 后紧接主预设 system 块的布局
      if (
        sysCharsSeen === 0 &&
        i === 0 &&
        i + 2 < items.length &&
        (items[i + 1].role === 'user' || items[i + 1].role === 'assistant') &&
        hasPreHistorySystemClusterAt(items, i + 2)
      ) {
        nonSysSeen += 1;
        continue;
      }
    }

    return i;
  }

  return items.length;
}

/**
 * 标记 `chatStartIdx` 之后哪些消息属于尾部 Post-History 区（Zone 3：如破限尾注、卢克之光定性声明、糖糖公司多段 CoT 预填、尾部 assistant 预填）。
 * @param {Array<{role: string, text: string}>} items
 * @param {number} chatStartIdx
 * @returns {boolean[]}
 */
function markPostHistoryFlags(items, chatStartIdx) {
  const flags = new Array(items.length).fill(false);
  if (chatStartIdx >= items.length) return flags;

  // 1. 查找真正的「Post-History system 屏障」：chatStartIdx 之后出现的连续 >= 2 条 system（或最末尾 system），
  //    且其后满足：
  //    (a) 不再存在 `user -> assistant -> user` 多轮历史交替；
  //    (b) 不再存在 `assistant -> user` 历史末楼交替（彻底兼容明日方舟 V2.1 等在 @Depth >= 2 插入多条连续 system 世界书的布局）；
  //    (c) 若前面尚未出现任何 chatHistory `user`（如开启了「去除历史用户消息」正则），其后不得仍有紧跟尾部 system 群的玩家 `user` 消息。
  let postBarrierIdx = -1;
  let seenUserBefore = items[chatStartIdx]?.role === 'user';
  for (let i = chatStartIdx + 1; i < items.length; i++) {
    if (items[i].role === 'user') {
      seenUserBefore = true;
      continue;
    }
    if (items[i].role !== 'system') continue;
    let runEnd = i;
    while (runEnd + 1 < items.length && items[runEnd + 1].role === 'system') {
      runEnd += 1;
    }
    const runLen = runEnd - i + 1;
    const isAtVeryTail = runEnd === items.length - 1;
    if (runLen >= 2 || isAtVeryTail) {
      let hasChatFloorPairAfter = false;
      let seenUserAfter = false;
      let seenAsstAfter = false;
      let seenAsstAfterUser = false;
      for (let m = runEnd + 1; m < items.length; m++) {
        if (items[m].role === 'user') {
          if (seenAsstAfter || seenAsstAfterUser) {
            hasChatFloorPairAfter = true;
            break;
          }
          seenUserAfter = true;
        } else if (items[m].role === 'assistant') {
          seenAsstAfter = true;
          if (seenUserAfter) {
            seenAsstAfterUser = true;
          }
        }
      }

      let hasMainSystemBarrierAfterSingleUser = false;
      if (!hasChatFloorPairAfter && seenUserAfter && !seenAsstAfter) {
        let sawUser = false;
        for (let m = runEnd + 1; m < items.length; m++) {
          if (items[m].role === 'user') {
            sawUser = true;
          } else if (sawUser && items[m].role === 'system') {
            const nextIsSys = m + 1 < items.length && items[m + 1].role === 'system';
            const sysAtTail = m === items.length - 1;
            if (
              (!seenUserBefore && (nextIsSys || sysAtTail)) ||
              (nextIsSys && m + 2 < items.length && items[m + 2].role === 'system')
            ) {
              hasMainSystemBarrierAfterSingleUser = true;
              break;
            }
          }
        }
      }

      if (!hasChatFloorPairAfter && !hasMainSystemBarrierAfterSingleUser) {
        postBarrierIdx = i;
        break;
      }
    }
    i = runEnd;
  }

  if (postBarrierIdx >= 0) {
    for (let i = postBarrierIdx; i < items.length; i++) {
      flags[i] = true;
    }
  }

  // 2. 仅当无 system 屏障（postBarrierIdx < 0）时，识别直接跟在 chatHistory 玩家消息末尾的「连续 >= 2 条 assistant 思维链/格式块」（如糖糖公司 V4.5）；
  //    要求前面已出现过至少一条 chatHistory user 消息，防止误伤「去除历史用户消息」正则产生的连续历史 assistant 楼层。
  if (postBarrierIdx < 0) {
    let seenChatUser = items[chatStartIdx]?.role === 'user';
    for (let i = chatStartIdx + 1; i < items.length; i++) {
      if (flags[i]) continue;
      if (items[i].role === 'user') {
        seenChatUser = true;
        continue;
      }
      if (items[i].role !== 'assistant') continue;
      let asstRunEnd = i;
      while (asstRunEnd + 1 < items.length && items[asstRunEnd + 1].role === 'assistant') {
        asstRunEnd += 1;
      }
      if (asstRunEnd > i && seenChatUser) {
        let hasLaterSingleAsst = false;
        for (let m = asstRunEnd + 1; m < items.length; m++) {
          if (items[m].role === 'assistant' && !flags[m]) {
            hasLaterSingleAsst = true;
            break;
          }
        }
        if (!hasLaterSingleAsst) {
          for (let m = i; m < items.length; m++) {
            flags[m] = true;
          }
          break;
        }
      }
      i = asstRunEnd;
    }
  }

  // 3. 最末尾若以 assistant 结尾（其后没有任何 user 消息），且前面已有至少一条 user 消息，则必为尾部预填（Prefill）
  let hasAnyChatUser = false;
  for (let i = chatStartIdx; i < items.length; i++) {
    if (items[i].role === 'user' && !flags[i]) {
      hasAnyChatUser = true;
      break;
    }
  }
  if (hasAnyChatUser) {
    for (let i = items.length - 1; i >= chatStartIdx; i--) {
      if (items[i].role === 'system') continue;
      if (items[i].role === 'assistant') {
        flags[i] = true;
      } else {
        break;
      }
    }
  }

  return flags;
}

/**
 * 计算会话键：锚定 `chatHistory` 首楼开场白与首条玩家消息（若存在），
 * 彻底免疫预设顶部 `🎲随机头部` / `{{roll}}` 每轮变动导致的缓存失灵，同时严格隔离同预设下的不同角色卡与新开对话。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 * @returns {string}
 */
export function computeChatKey(messages) {
  const normalizedItems = [];
  for (const m of messages || []) {
    if (!m || m.role === 'tool') continue;
    const text = extractTextContent(m.content, m.tool_calls);
    if (!text) continue;
    normalizedItems.push({ role: String(m.role || ''), text });
  }

  if (normalizedItems.length === 0) {
    return sha256Short('empty');
  }

  const chatStartIdx = findChatStartIndex(normalizedItems);
  let openingGreetingSlice = '';
  let firstUserSlice = '';

  if (chatStartIdx < normalizedItems.length) {
    const firstChat = normalizedItems[chatStartIdx];
    if (firstChat.role === 'assistant') {
      openingGreetingSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 384));
    } else if (firstChat.role === 'user') {
      firstUserSlice = normalizeParagraphForFingerprint(firstChat.text.slice(0, 256));
    }
  }

  if (openingGreetingSlice || firstUserSlice) {
    return sha256Short(`chat_v2|${openingGreetingSlice}|${firstUserSlice}`);
  }

  const first = normalizedItems[0];
  const fallbackSlice = normalizeParagraphForFingerprint(first.text.slice(0, 512));
  return sha256Short(`fallback_v2|${first.role}|${fallbackSlice}`);
}

/**
 * 三区结构化解析：将 `messages` 拆分为 Pre-History 预设、历史对话、本轮真实玩家输入与 Post-History 尾部锚点，
 * 同时产出 `nonSystemSeq` 供第 2 轮起的有状态前后缀差分引擎精确提纯新增输入。
 * @param {Array<{role?: string, content?: unknown, tool_calls?: Array<any>}>} messages
 */
export function analyzeMessages(messages) {
  const rawItems = [];
  for (let i = 0; i < (messages || []).length; i++) {
    const msg = messages[i];
    if (!msg || msg.role === 'tool') continue;
    const role = String(msg.role || '');
    const text = extractTextContent(msg.content, msg.tool_calls);
    if (!text || !text.trim()) continue;
    rawItems.push({ role, text });
  }

  const chatStartIdx = findChatStartIndex(rawItems);
  const postFlags = markPostHistoryFlags(rawItems, chatStartIdx);

  // 在真实 chatHistory 区（chatStartIdx 之后且非 Post-History）寻找最后一条已完成的历史 assistant 回复楼层
  let lastChatAssistantIdx = -1;
  for (let i = rawItems.length - 1; i >= chatStartIdx; i--) {
    if (!postFlags[i] && rawItems[i].role === 'assistant') {
      lastChatAssistantIdx = i;
      break;
    }
  }

  const activeTurnStartIdx = lastChatAssistantIdx >= 0 ? lastChatAssistantIdx + 1 : chatStartIdx;

  const systemSegments = [];
  const preDialogueParts = [];
  const priorDialogueParts = [];
  const priorUserHashes = [];
  const chatAssistants = [];
  const chatAssistantHashes = [];
  const activePlayerParts = [];
  const activePromptParts = [];
  const nonSystemSeq = [];

  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const isPost = postFlags[i];

    if (item.role === 'system') {
      systemSegments.push(item.text);
      continue;
    }

    if (item.role !== 'user' && item.role !== 'assistant') {
      continue;
    }

    const hash = sha256Short(normalizeParagraphForFingerprint(item.text));
    nonSystemSeq.push({
      role: item.role,
      text: item.text,
      hash,
      isPostHistory: isPost,
      isPreHistory: i < chatStartIdx,
    });

    if (i >= chatStartIdx && !isPost && item.role === 'assistant') {
      const { coreHash, anchors } = extractFloorAnchors(item.text);
      chatAssistants.push({ hash, coreHash, anchors });
      chatAssistantHashes.push(hash);
    }

    if (i < chatStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      preDialogueParts.push(`${label}: ${item.text}`);
    } else if (i < activeTurnStartIdx) {
      const label = item.role === 'assistant' ? 'Assistant' : 'User';
      priorDialogueParts.push(`${label}: ${item.text}`);
      if (item.role === 'user' && !isPost) {
        priorUserHashes.push(hash);
      }
    } else {
      activePromptParts.push(item.text);
      if (item.role === 'user' && !isPost) {
        activePlayerParts.push(item.text);
      }
    }
  }

  let promptBodyText = activePromptParts.join('\n\n');
  let playerUserText = activePlayerParts.join('\n\n');

  // 兜底：若极端情况下无任何 chatHistory 非 system 消息（如纯 system 请求或全在 pre 区）
  if (!promptBodyText && rawItems.length > 0) {
    const lastItem = rawItems[rawItems.length - 1];
    promptBodyText = lastItem.text;
    playerUserText = lastItem.text;
  }
  if (!playerUserText) {
    playerUserText = promptBodyText;
  }

  // 检测酒馆是否开启了 `Single user message`（把数万字全部压进唯一一条 user 消息，无任何 system）
  const isSingleMergedUserMessage =
    systemSegments.length === 0 && rawItems.length === 1 && promptBodyText.length > 4000;

  const systemBlocks = [];
  if (systemSegments.length > 0) {
    systemBlocks.push(systemSegments.join('\n'));
  }
  if (preDialogueParts.length > 0) {
    systemBlocks.push(`<preset_preamble>\n${preDialogueParts.join('\n\n')}\n</preset_preamble>`);
  }
  if (priorDialogueParts.length > 0) {
    systemBlocks.push(
      `<prior_conversation_history>\n${priorDialogueParts.join('\n\n')}\n</prior_conversation_history>`,
    );
  }
  const systemPrompt = systemBlocks.join('\n\n');

  return {
    userText: promptBodyText,
    playerUserText,
    userHash: sha256Short(normalizeParagraphForFingerprint(playerUserText)),
    systemSegments,
    systemPrompt,
    priorUserHashes,
    chatAssistants,
    chatAssistantHashes,
    lastChatAssistantHash:
      chatAssistantHashes.length > 0 ? chatAssistantHashes[chatAssistantHashes.length - 1] : null,
    lastChatAssistantCoreHash:
      chatAssistants.length > 0 ? chatAssistants[chatAssistants.length - 1].coreHash : null,
    lastChatAssistantAnchors:
      chatAssistants.length > 0 ? chatAssistants[chatAssistants.length - 1].anchors : [],
    nonSystemSeq,
    isSingleMergedUserMessage,
  };
}

/**
 * 严密判断会话时间线是否正常向前推进（即上一轮模型生成的回复已被酒馆纳入历史楼层，且未发生删楼回退）：
 * 1. 若上一轮被手动中止（`lastTurnWasAborted`）且楼层数未严格 `+1`，一律重建以清掉半截脏状态；
 * 2. 提取剥除 `<think>` / `<details>` / 代码块状态栏后的纯正文核心指纹 `coreHash`，防止 `min_depth` 状态栏正则在删楼后改变旧楼层哈希骗过检测；
 * 3. 若历史 `assistant` 楼层数持平或减少（`currCount <= prevCount`），仅当「上一轮末尾楼层完好退居当前倒数第二楼且末尾是全新楼层」（即 `hide` 插件隐藏顶部旧楼层）时放行保缓存；任何删后面楼层从中间玩、撤回改词、重 Roll 均 100% 返回 `false` 触发重建。
 */
export function didTimelineAdvance(entry, analyzed, siblingKnownCores = null) {
  if (!entry || !entry.hasCompletedAnyTurn) {
    return true;
  }

  const currAsst = Array.isArray(analyzed.chatAssistants) ? analyzed.chatAssistants : [];
  const prevCount = entry.lastChatAssistantCount ?? 0;
  const prevLastCore = entry.lastChatAssistantCoreHash ?? null;
  const prevLastAnchors =
    Array.isArray(entry.lastChatAssistantAnchors) && entry.lastChatAssistantAnchors.length > 0
      ? entry.lastChatAssistantAnchors
      : prevLastCore
        ? [prevLastCore]
        : [];
  const lastGenAnchors =
    Array.isArray(entry.lastGeneratedReplyAnchors) && entry.lastGeneratedReplyAnchors.length > 0
      ? entry.lastGeneratedReplyAnchors
      : entry.lastGeneratedReplyCoreHash
        ? [entry.lastGeneratedReplyCoreHash]
        : [];

  if (currAsst.length === 0) {
    return false;
  }

  if (entry.lastTurnWasAborted && currAsst.length <= prevCount) {
    return false;
  }

  const currLast = currAsst[currAsst.length - 1];
  const seenFull = entry.seenChatAssistantHashes;
  const seenCore = entry.seenChatAssistantCoreHashes;
  const isAlreadySeenFloor =
    Boolean(seenFull?.has(currLast.hash)) || floorMatchesSet(currLast, seenCore);

  const floorMatchesPrevLast = (floor) =>
    Boolean(floor) &&
    (anchorsOverlap(floor.anchors || [floor.coreHash], prevLastAnchors) ||
      (prevLastCore && floor.coreHash === prevLastCore));

  const floorMatchesLastGen = (floor) =>
    Boolean(floor) &&
    lastGenAnchors.length > 0 &&
    anchorsOverlap(floor.anchors || [floor.coreHash], lastGenAnchors);

  const matchesCrossModelReturn = () => {
    if (lastGenAnchors.length === 0 || !siblingKnownCores || siblingKnownCores.size === 0) {
      return false;
    }
    const ownReplyIdx = currAsst.findIndex((a) => floorMatchesLastGen(a));
    if (ownReplyIdx < 0 || ownReplyIdx >= currAsst.length - 1) {
      return false;
    }
    const trailing = currAsst.slice(ownReplyIdx + 1);
    return trailing.every((a) => floorMatchesSet(a, siblingKnownCores));
  };

  if (currAsst.length > prevCount) {
    // 楼层数增长（常规续聊 N -> N+1）：校验上一轮末尾楼层仍完好保留在原位、倒数第二位或副模型救场衔接链上
    if (prevCount > 0 && prevLastAnchors.length > 0) {
      const atPrevSlot = floorMatchesPrevLast(currAsst[prevCount - 1]);
      const atSecondLast = floorMatchesPrevLast(currAsst[currAsst.length - 2]);
      if (!atPrevSlot && !atSecondLast && !matchesCrossModelReturn()) {
        return false;
      }
    }
    if (isAlreadySeenFloor) {
      // 仅容许角色连续两轮回复完全相同的极短台词（如“……”），此时楼层数必须严格 +1 且没有中止
      return !entry.lastTurnWasAborted && currAsst.length === prevCount + 1;
    }
    return true;
  }

  // 楼层数未增长（currAsst.length <= prevCount）：
  // 合法推进场景是 `hide` 插件 / 远楼层正则滑窗（或自动总结后批量隐藏早期旧楼层）同时底部新增了最新回复
  if (isAlreadySeenFloor) {
    return false;
  }
  if (prevCount > 0 && prevLastAnchors.length > 0) {
    if (currAsst.length >= 2 && floorMatchesPrevLast(currAsst[currAsst.length - 2])) {
      return true;
    }
    if (currAsst.length === 1 && floorMatchesLastGen(currAsst[0])) {
      return true;
    }
    if (matchesCrossModelReturn()) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * 检测本轮请求是否为与上一轮序列 100% 一致的纯重 Roll（未删楼、未改玩家台词、且上一轮未中途停止）。
 */
export function isExactRerollRequest(entry, analyzed) {
  if (!entry || !entry.hasCompletedAnyTurn || entry.lastTurnWasAborted) {
    return false;
  }
  const prev = entry.prevNonSystemSeq;
  const curr = analyzed.nonSystemSeq;
  if (!Array.isArray(prev) || prev.length === 0 || prev.length !== curr.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i++) {
    if (prev[i].role !== curr[i].role || prev[i].hash !== curr[i].hash) {
      return false;
    }
  }
  return true;
}

/**
 * 有状态前后缀差分：对比上一轮与本轮的 `nonSystemSeq`（全部 user/assistant 序列），
 * 自动剥离固定前置引导与固定尾部锚点（如卢克之光 231 字底部声明、糖糖公司尾部多段 CoT），
 * 100% 精准提取本轮真实新增的玩家输入，同时支持「副模型救场切回主模型时的中间回合自动补齐」与真正的重 Roll 识别。
 */
export function resolveReusedTurnDelta(entry, analyzed) {
  const prev = entry.prevNonSystemSeq;
  const curr = analyzed.nonSystemSeq;

  if (!Array.isArray(prev) || prev.length === 0 || analyzed.isSingleMergedUserMessage) {
    const isRegenFallback =
      entry.lastPlayerUserText !== null &&
      entry.lastPlayerUserText === analyzed.playerUserText &&
      analyzed.priorUserHashes.length === entry.priorUserCountAtLastTurn;
    return {
      isRegenerate: isRegenFallback,
      bridgedTurnsCount: 0,
      playerUserText: analyzed.playerUserText,
      promptBodyText: analyzed.userText,
    };
  }

  // 1. 计算最长公共前缀（自动跳过前置引导 + 全部未变动旧楼层）
  let prefixLen = 0;
  const maxPrefix = Math.min(prev.length, curr.length);
  while (
    prefixLen < maxPrefix &&
    prev[prefixLen].role === curr[prefixLen].role &&
    prev[prefixLen].hash === curr[prefixLen].hash
  ) {
    prefixLen += 1;
  }

  // 完全一致 => 100% 确认为酒馆纯重 Roll（Regenerate），原样重发上一轮记录的完整本轮消息体
  if (prev.length === curr.length && prefixLen === curr.length) {
    return {
      isRegenerate: true,
      bridgedTurnsCount: 0,
      playerUserText: entry.lastPlayerUserText || analyzed.playerUserText,
      promptBodyText: entry.lastPromptBodyText || analyzed.userText,
    };
  }

  // 2. 计算最长公共后缀（自动剥离卢克之光 231 字底部 user、尾部格式强调、糖糖公司尾部多段 assistant CoT 等不变锚点）
  let suffixLen = 0;
  const maxSuffix = Math.min(prev.length - prefixLen, curr.length - prefixLen);
  while (
    suffixLen < maxSuffix &&
    prev[prev.length - 1 - suffixLen].role === curr[curr.length - 1 - suffixLen].role &&
    prev[prev.length - 1 - suffixLen].hash === curr[curr.length - 1 - suffixLen].hash
  ) {
    suffixLen += 1;
  }

  const delta = curr.slice(prefixLen, curr.length - suffixLen);
  const tailSuffix = curr.slice(curr.length - suffixLen);

  // 3. 定位中间切片 `delta` 中的历史 assistant 楼层：
  //    - 过滤掉 `hide` 滑窗平移引起的已见旧楼层，提取真正自本轨道上一轮以来新出现的 assistant 楼层 `unseenChatAsstIndicesInDelta`；
  //    - 常规单模型续聊（新出现 assistant <= 1）：直接跳过至最后一条历史 assistant，后面即为本轮新输入；
  //    - 跨模型分轨回归（不论是否开启 `hide` 滑窗，新出现 assistant >= 2）：
  //      第一条新出现 assistant 是本轨道上次生成的回复，其后至 `deltaLastChatAsstIdx` 均由副模型救场生成，自动组装为剧情同步块补给主模型！
  const chatAsstIndicesInDelta = [];
  const unseenChatAsstIndicesInDelta = [];
  for (let i = 0; i < delta.length; i++) {
    if (delta[i].role === 'assistant' && !delta[i].isPostHistory && !delta[i].isPreHistory) {
      chatAsstIndicesInDelta.push(i);
      const { anchors } = extractFloorAnchors(delta[i].text);
      const alreadySeen =
        Boolean(entry.seenChatAssistantHashes?.has(delta[i].hash)) ||
        anchors.some((h) => entry.seenChatAssistantCoreHashes?.has(h));
      if (!alreadySeen) {
        unseenChatAsstIndicesInDelta.push(i);
      }
    }
  }

  const deltaLastChatAsstIdx =
    chatAsstIndicesInDelta.length > 0 ? chatAsstIndicesInDelta[chatAsstIndicesInDelta.length - 1] : -1;

  let bridgedBlock = '';
  let bridgedTurnsCount = 0;
  if (unseenChatAsstIndicesInDelta.length >= 2) {
    const startIdx = unseenChatAsstIndicesInDelta[0] + 1;
    const missedSlice = delta.slice(startIdx, deltaLastChatAsstIdx + 1).filter((x) => !x.isPostHistory && !x.isPreHistory);
    if (missedSlice.length > 0) {
      bridgedTurnsCount = missedSlice.filter((x) => x.role === 'assistant').length;
      const lines = missedSlice.map((x) => `${x.role === 'assistant' ? 'Assistant' : 'User'}: ${x.text}`);
      bridgedBlock =
        '[中间轮次剧情同步（以下对话由副模型在中间轮次救场生成，请将其视为已发生的正式剧情并自然衔接回应下方最新输入）]\n' +
        lines.join('\n\n');
    }
  }

  const newTurnItems = deltaLastChatAsstIdx >= 0 ? delta.slice(deltaLastChatAsstIdx + 1) : delta;

  let playerUserText = '';
  const bodyParts = [];
  if (bridgedBlock) {
    bodyParts.push(bridgedBlock);
  }

  if (newTurnItems.length > 0) {
    const primaryUserItems = newTurnItems.filter((x) => x.role === 'user' && !x.isPostHistory);
    const fallbackUserItems = primaryUserItems.length > 0 ? primaryUserItems : newTurnItems.filter((x) => x.role === 'user');
    playerUserText = fallbackUserItems.map((x) => x.text).join('\n\n');
    for (const item of newTurnItems) {
      bodyParts.push(item.text);
    }
  } else if (delta.length > 0) {
    // 典型场景：玩家未发新 user 楼层，直接点击了「继续生成（Continue）」，此时 delta 里只有上一轮新增的 assistant 楼层
    playerUserText = '[请紧接上文自然续写]';
    bodyParts.push(playerUserText);
  } else {
    // 罕见场景：玩家删除了末尾若干楼层回退到更早状态重新生成
    playerUserText = analyzed.playerUserText;
    bodyParts.push(analyzed.userText);
    return {
      isRegenerate: false,
      bridgedTurnsCount: 0,
      playerUserText,
      promptBodyText: bodyParts.join('\n\n'),
    };
  }

  // 4. 附带短小精悍的固定尾部破限/格式锚点（如卢克之光 231 字声明 + 尾部 CoT 规则），保证每轮防撞甲与输出格式稳定
  if (tailSuffix.length > 0) {
    const tailText = tailSuffix.map((x) => x.text).join('\n\n');
    if (tailText.length <= MAX_TAIL_ANCHOR_REPEAT_CHARS) {
      bodyParts.push(tailText);
    }
  }

  const promptBodyText = bodyParts.join('\n\n');
  if (!playerUserText) {
    playerUserText = promptBodyText;
  }

  return {
    isRegenerate: false,
    bridgedTurnsCount,
    playerUserText,
    promptBodyText,
  };
}

export function foldMessages(messages, hasLiveSession) {
  const analyzed = analyzeMessages(messages);
  if (hasLiveSession) {
    return { systemPrompt: '', userText: analyzed.userText };
  }
  return { systemPrompt: analyzed.systemPrompt, userText: analyzed.userText };
}

export class SessionPool {
  /**
   * @param {object} options
   * @param {string} [options.agyPath]
   * @param {string} options.workspacesRoot
   * @param {number} [options.idleTimeoutMs]
   * @param {number} [options.turnTimeoutMs]
   * @param {boolean} [options.includeThoughts]
   * @param {boolean} [options.autoRebuildOnEdit]
   * @param {boolean} [options.injectWorldbookDelta]
   * @param {boolean} [options.useSandbox]
   * @param {string} [options.proxyUrl]
   * @param {(level: string, event: string, meta?: object) => void} [options.log]
   */
  constructor(options) {
    this.agyPath = options.agyPath || DEFAULT_AGY_PATH;
    this.workspacesRoot = options.workspacesRoot;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 30 * 60 * 1000;
    this.turnTimeoutMs = options.turnTimeoutMs ?? 300 * 1000;
    this.includeThoughts = Boolean(options.includeThoughts);
    // 默认开启「删楼 / 撤回改词 / 重Roll / 新开对话」时间线回退自动重建（零误伤正常续聊缓存，彻底防止模型记住已删剧情）
    this.autoRebuildOnRewind = options.autoRebuildOnRewind !== false;
    // 可选「纯重 Roll 保缓存省额度模式」（Pro 账号推荐：纯点重 Roll 不销毁会话，自动附带作废上一版草稿指令继续吃 85% 缓存；真删楼仍自动重建）
    this.keepCacheOnReroll = Boolean(options.keepCacheOnReroll);
    // 默认关闭前文微变强制重建，防止酒馆深度注入（@Depth）与提示词正则误杀缓存
    this.autoRebuildOnEdit = Boolean(options.autoRebuildOnEdit);
    this.injectWorldbookDelta = options.injectWorldbookDelta !== false;
    // 安卓原生 Termux 非 Root 环境内核不支持 Linux User Namespace 沙箱，默认跳过避免首轮无效重试延迟（协议层仍 100% 拦截全部工具）
    this.useSandbox =
      options.useSandbox !== undefined
        ? Boolean(options.useSandbox) && (!isAndroidPlatform() || process.env.AGY_ACP_SANDBOX === '1')
        : !isAndroidPlatform();
    this.proxyUrl = normalizeProxyUrl(options.proxyUrl || '');
    this.log = options.log || (() => {});

    /** @type {Map<string, any>} */
    this.sessions = new Map();
    /** @type {Map<string, Set<string>>} */
    this.chatLineageCores = new Map();
    /** @type {Map<string, Promise<unknown>>} */
    this.chatQueues = new Map();
    /** @type {Promise<unknown>} */
    this.globalQueue = Promise.resolve();
    this.disposed = false;

    this.latestTier = null;
    /** @type {Array<{ts: string, code: string, message: string}>} */
    this.warnings = [];
    /** @type {Array<{ts: string, model: string, error: string}>} */
    this.recentErrors = [];
    this.lastTurnMetrics = null;
    this.totals = {
      turns: 0,
      reusedTurns: 0,
      rebuiltTurns: 0,
      inputTokens: 0,
      outputTokens: 0,
      cachedReadTokens: 0,
      thoughtTokens: 0,
      totalTokens: 0,
      byModel: {},
    };

    this.reapTimer = setInterval(() => {
      this.reapIdleSessions().catch((err) => {
        this.log('WARN', 'session_reap_error', { error: err.message });
      });
    }, 60_000);
    this.reapTimer.unref?.();
  }

  /**
   * 记录耗额诊断告警（去重保留最近 5 条，供前端面板直接提示用户优化设置）。
   * @param {string} code
   * @param {string} message
   */
  addWarning(code, message) {
    const existingIdx = this.warnings.findIndex((w) => w.code === code);
    const item = { ts: new Date().toISOString(), code, message };
    if (existingIdx >= 0) {
      this.warnings.splice(existingIdx, 1);
    }
    this.warnings.unshift(item);
    if (this.warnings.length > 5) {
      this.warnings.length = 5;
    }
  }

  clearWarnings() {
    this.warnings = [];
    this.recentErrors = [];
  }

  recordError(model, errMsg) {
    const cleaned = String(errMsg || 'unknown error')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    this.recentErrors.unshift({
      ts: new Date().toISOString(),
      model: String(model || 'default'),
      error: cleaned,
    });
    if (this.recentErrors.length > 5) {
      this.recentErrors.length = 5;
    }
  }

  /**
   * 运行期动态调整配置（无需重启 SillyTavern）。
   */
  updateConfig(patch = {}) {
    if (typeof patch.turnTimeoutSeconds === 'number' && Number.isFinite(patch.turnTimeoutSeconds)) {
      const clamped = Math.max(30, Math.min(900, Math.round(patch.turnTimeoutSeconds)));
      this.turnTimeoutMs = clamped * 1000;
    }
    if (typeof patch.includeThoughts === 'boolean') {
      this.includeThoughts = patch.includeThoughts;
      for (const entry of this.sessions.values()) {
        entry.client.includeThoughts = patch.includeThoughts;
      }
    }
    if (typeof patch.autoRebuildOnRewind === 'boolean') {
      this.autoRebuildOnRewind = patch.autoRebuildOnRewind;
    }
    if (typeof patch.keepCacheOnReroll === 'boolean') {
      this.keepCacheOnReroll = patch.keepCacheOnReroll;
    }
    if (typeof patch.autoRebuildOnEdit === 'boolean') {
      this.autoRebuildOnEdit = patch.autoRebuildOnEdit;
    }
    if (typeof patch.injectWorldbookDelta === 'boolean') {
      this.injectWorldbookDelta = patch.injectWorldbookDelta;
    }
    if (typeof patch.proxyUrl === 'string') {
      this.proxyUrl = normalizeProxyUrl(patch.proxyUrl);
    }
    this.log('INFO', 'session_pool_config_updated', {
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      keepCacheOnReroll: this.keepCacheOnReroll,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      hasCustomProxy: Boolean(this.proxyUrl),
    });
  }

  /**
   * 手动重置指定 laneKey / chatKey 或全部活跃会话。
   * @param {string} [targetKey]
   */
  async resetSessions(targetKey = '') {
    return this.#runWithGlobalLock(async () => {
      const targets = [];
      if (targetKey) {
        const affectedChatKeys = new Set();
        for (const [key, entry] of this.sessions) {
          if (key === targetKey || entry.chatKey === targetKey) {
            this.sessions.delete(key);
            affectedChatKeys.add(entry.chatKey);
            targets.push(entry);
          }
        }
        for (const ck of affectedChatKeys) {
          const stillHasLane = [...this.sessions.values()].some((e) => e.chatKey === ck);
          if (!stillHasLane) {
            this.chatLineageCores.delete(ck);
          }
        }
      } else {
        for (const entry of this.sessions.values()) {
          targets.push(entry);
        }
        this.sessions.clear();
        this.chatLineageCores.clear();
      }

      await Promise.allSettled(targets.map((entry) => entry.client.close()));
      this.log('INFO', 'sessions_reset', {
        target: targetKey || 'all',
        closedCount: targets.length,
      });
      return { closedCount: targets.length };
    });
  }

  runChatTurn({ messages, model, onStart, onChunk, signal }) {
    if (this.disposed) {
      return Promise.reject(new Error('SessionPool has been shut down'));
    }

    const rawChatKey = computeChatKey(messages);
    const analyzed = analyzeMessages(messages);
    const queueChatKey = this.#resolveChatKey(rawChatKey, analyzed, true);

    const task = async () => {
      if (signal?.aborted) {
        return {
          chatKey: queueChatKey,
          text: '',
          stopReason: 'cancelled',
          finishReason: 'stop',
          usage: null,
          timedOut: false,
          aborted: true,
          permissionDeniedCount: 0,
        };
      }

      return this.#runWithGlobalLock(() =>
        this.#executeTurn(rawChatKey, analyzed, model, { onStart, onChunk, signal }),
      );
    };

    const prevChatChain = this.chatQueues.get(queueChatKey) || Promise.resolve();
    const nextChatChain = prevChatChain.then(task, task);
    const trackedChain = nextChatChain
      .catch(() => {})
      .finally(() => {
        if (this.chatQueues.get(queueChatKey) === trackedChain) {
          this.chatQueues.delete(queueChatKey);
        }
      });
    this.chatQueues.set(queueChatKey, trackedChain);

    return nextChatChain;
  }

  async reapIdleSessions() {
    if (this.disposed) return;
    const now = Date.now();
    const expired = [];

    for (const [laneKey, entry] of this.sessions) {
      if (!entry.busy && now - entry.lastActiveAt > this.idleTimeoutMs) {
        expired.push([laneKey, entry]);
      }
    }

    for (const [laneKey, entry] of expired) {
      if (this.sessions.get(laneKey) !== entry) continue;
      this.sessions.delete(laneKey);
      const stillHasLane = [...this.sessions.values()].some((e) => e.chatKey === entry.chatKey);
      if (!stillHasLane) {
        this.chatLineageCores.delete(entry.chatKey);
      }
      this.log('INFO', 'session_idle_reaped', {
        chatKey: entry.chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        idleMs: now - entry.lastActiveAt,
      });
      await entry.client.close();
    }
  }

  getStats() {
    const items = [];
    for (const [laneKey, entry] of this.sessions) {
      items.push({
        chatKey: entry.chatKey,
        laneKey,
        modelFamily: entry.modelFamily,
        sessionId: entry.client.sessionId,
        pid: entry.client.child?.pid ?? null,
        model: entry.client.currentModel,
        busy: entry.busy,
        turnCount: entry.turnCount,
        createdAt: new Date(entry.createdAt).toISOString(),
        lastActiveAt: new Date(entry.lastActiveAt).toISOString(),
        contextWindow: entry.client.contextWindow,
        lastUsage: entry.lastUsage || null,
      });
    }
    return {
      activeSessions: items.length,
      queuedChats: this.chatQueues.size,
      idleTimeoutMinutes: Math.round(this.idleTimeoutMs / 60_000),
      turnTimeoutSeconds: Math.round(this.turnTimeoutMs / 1000),
      includeThoughts: this.includeThoughts,
      autoRebuildOnRewind: this.autoRebuildOnRewind,
      keepCacheOnReroll: this.keepCacheOnReroll,
      autoRebuildOnEdit: this.autoRebuildOnEdit,
      injectWorldbookDelta: this.injectWorldbookDelta,
      tier: this.latestTier,
      warnings: this.warnings,
      recentErrors: this.recentErrors,
      lastTurnMetrics: this.lastTurnMetrics,
      totals: this.totals,
      sessions: items,
    };
  }

  async closeAll() {
    this.disposed = true;
    if (this.reapTimer) {
      clearInterval(this.reapTimer);
      this.reapTimer = null;
    }

    const entries = [...this.sessions.values()];
    this.sessions.clear();
    this.chatLineageCores.clear();

    await Promise.allSettled(entries.map((entry) => entry.client.close()));
    this.log('INFO', 'session_pool_closed', { closedCount: entries.length });
  }

  #runWithGlobalLock(fn) {
    const next = this.globalQueue.then(fn, fn);
    this.globalQueue = next.catch(() => {});
    return next;
  }

  #recordUsage(model, usage, { reused, rebuilt }) {
    if (!usage || typeof usage !== 'object') return;
    const input = Number(usage.inputTokens || 0);
    const output = Number(usage.outputTokens || 0);
    const cached = Number(usage.cachedReadTokens || 0);
    const thought = Number(usage.thoughtTokens || 0);
    const total = Number(usage.totalTokens || input + output);

    this.totals.turns += 1;
    if (reused) this.totals.reusedTurns += 1;
    if (rebuilt) this.totals.rebuiltTurns += 1;
    this.totals.inputTokens += input;
    this.totals.outputTokens += output;
    this.totals.cachedReadTokens += cached;
    this.totals.thoughtTokens += thought;
    this.totals.totalTokens += total;

    const promptTotal = input + cached;
    this.lastTurnMetrics = {
      ts: new Date().toISOString(),
      model: model || 'default',
      reused,
      rebuilt,
      inputTokens: input,
      cachedReadTokens: cached,
      outputTokens: output,
      thoughtTokens: thought,
      cacheHitPercent: promptTotal > 0 ? Math.round((cached / promptTotal) * 1000) / 10 : 0,
    };

    if (thought >= 5000 || output >= 10000) {
      this.addWarning(
        'high_output_burn',
        `最近一轮输出了 ${output.toLocaleString()} Token（含思考 ${thought.toLocaleString()}），输出单价远高于输入缓存。若掉额度过快，建议切到 -medium 或 -low 模型档位。`,
      );
    }

    const key = model || 'default';
    if (!this.totals.byModel[key]) {
      this.totals.byModel[key] = {
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        cachedReadTokens: 0,
        thoughtTokens: 0,
        totalTokens: 0,
      };
    }
    const bucket = this.totals.byModel[key];
    bucket.turns += 1;
    bucket.inputTokens += input;
    bucket.outputTokens += output;
    bucket.cachedReadTokens += cached;
    bucket.thoughtTokens += thought;
    bucket.totalTokens += total;
  }

  #hasHistoryDiverged(entry, analyzed) {
    const incomingPrior = analyzed.priorUserHashes;
    const recordedSent = entry.sentUserHashes;

    if (incomingPrior.length === 0) {
      return false;
    }

    const overlap = Math.min(incomingPrior.length, recordedSent.length);
    for (let i = 0; i < overlap; i++) {
      if (incomingPrior[i] !== recordedSent[i]) {
        return true;
      }
    }

    if (
      analyzed.playerUserText === entry.lastPlayerUserText &&
      incomingPrior.length === entry.priorUserCountAtLastTurn
    ) {
      return false;
    }

    if (incomingPrior.length < entry.priorUserCountAtLastTurn) {
      return true;
    }

    return false;
  }

  /**
   * 解析当前请求所属的真实会话 `chatKey`：
   * 1. 若表面 `rawChatKey`（基于当前可见首楼计算）在会话池中已有活跃轨道，直接命中；
   * 2. 若因 `hide` 自动隐藏旧楼层 / 总结滑窗隐藏了首楼开场白导致表面 `rawChatKey` 每轮漂移，
   *    通过比对当前可见历史 `assistant` 楼层的 `coreHash` 链是否与某个活跃会话已知楼层连续衔接，
   *    自动继承原会话 `chatKey`，确保开启 `hide` 滑窗聊百层也能全程维持单进程与 85%+ 缓存命中。
   * @param {string} rawChatKey
   * @param {ReturnType<typeof analyzeMessages>} analyzed
   * @param {boolean} [silent]
   * @returns {string}
   */
  #resolveChatKey(rawChatKey, analyzed, silent = false) {
    for (const entry of this.sessions.values()) {
      if (entry.chatKey === rawChatKey && entry.client.isAlive()) {
        return rawChatKey;
      }
    }

    const currAsst = Array.isArray(analyzed?.chatAssistants) ? analyzed.chatAssistants : [];
    if (this.sessions.size === 0 || currAsst.length === 0) {
      return rawChatKey;
    }

    /** @type {Map<string, { knownCores: Set<string>, lastAsstCores: Set<string>, lastGenCores: Set<string>, lastActiveAt: number }>} */
    const candidates = new Map();
    for (const entry of this.sessions.values()) {
      if (!entry.client.isAlive()) continue;
      let group = candidates.get(entry.chatKey);
      if (!group) {
        group = {
          knownCores: new Set(this.chatLineageCores.get(entry.chatKey) || []),
          lastAsstCores: new Set(),
          lastGenCores: new Set(),
          lastActiveAt: 0,
        };
        candidates.set(entry.chatKey, group);
      }
      if (entry.seenChatAssistantCoreHashes) {
        for (const h of entry.seenChatAssistantCoreHashes) {
          group.knownCores.add(h);
        }
      }
      if (Array.isArray(entry.lastChatAssistantAnchors)) {
        for (const h of entry.lastChatAssistantAnchors) {
          group.knownCores.add(h);
          group.lastAsstCores.add(h);
        }
      } else if (entry.lastChatAssistantCoreHash) {
        group.knownCores.add(entry.lastChatAssistantCoreHash);
        group.lastAsstCores.add(entry.lastChatAssistantCoreHash);
      }
      if (Array.isArray(entry.lastGeneratedReplyAnchors)) {
        for (const h of entry.lastGeneratedReplyAnchors) {
          group.knownCores.add(h);
          group.lastGenCores.add(h);
        }
      } else if (entry.lastGeneratedReplyCoreHash) {
        group.knownCores.add(entry.lastGeneratedReplyCoreHash);
        group.lastGenCores.add(entry.lastGeneratedReplyCoreHash);
      }
      if (entry.lastActiveAt > group.lastActiveAt) {
        group.lastActiveAt = entry.lastActiveAt;
      }
    }

    let bestChatKey = null;
    let bestScore = -1;
    let bestActiveAt = -1;

    for (const [candidateKey, group] of candidates) {
      // 1) 正向滑窗推进：前 N-1 层全部在已知多锚点集合中有交集（末尾第 N 层为刚生成的新楼层）
      const forwardMatch =
        currAsst.length >= 2 && currAsst.slice(0, -1).every((a) => floorMatchesSet(a, group.knownCores));
      // 2) 反向滑窗回退（删掉底部楼层后 hide 重新露出顶部更早旧楼层）、重 Roll 或单楼滑窗：
      //    从首个命中的已知楼层起直至最末尾楼层构成连续非空已知后缀（同时杜绝同卡分叉分支 [A1, B2, B3] 误匹配）
      const firstKnownIdx = currAsst.findIndex((a) => floorMatchesSet(a, group.knownCores));
      const backwardSuffixMatch =
        firstKnownIdx >= 0 && currAsst.slice(firstKnownIdx).every((a) => floorMatchesSet(a, group.knownCores));

      if (!forwardMatch && !backwardSuffixMatch) continue;

      let matchedCount = 0;
      for (const a of currAsst) {
        if (floorMatchesSet(a, group.knownCores)) {
          matchedCount += 1;
        }
      }
      const lastFloor = currAsst[currAsst.length - 1];
      const secondLastFloor = currAsst.length >= 2 ? currAsst[currAsst.length - 2] : null;
      let score = matchedCount * 10;
      if (floorMatchesSet(lastFloor, group.lastGenCores)) {
        score += 5;
      }
      if (secondLastFloor && floorMatchesSet(secondLastFloor, group.lastAsstCores)) {
        score += 3;
      }

      if (score > bestScore || (score === bestScore && group.lastActiveAt > bestActiveAt)) {
        bestScore = score;
        bestActiveAt = group.lastActiveAt;
        bestChatKey = candidateKey;
      }
    }

    if (bestChatKey && bestChatKey !== rawChatKey) {
      if (!silent) {
        this.log('INFO', 'session_sliding_window_key_inherited', {
          rawChatKey,
          inheritedChatKey: bestChatKey,
          visibleAssistantFloors: currAsst.length,
        });
      }
      return bestChatKey;
    }

    return rawChatKey;
  }

  /**
   * 收集同一 `chatKey` 下其他模型轨道（如副模型救场轨道）已知/刚生成的楼层 `coreHash`。
   * @param {string} chatKey
   * @param {string} excludeLaneKey
   * @returns {Set<string>}
   */
  #collectSiblingKnownCores(chatKey, excludeLaneKey) {
    const out = new Set();
    for (const [key, entry] of this.sessions) {
      if (key === excludeLaneKey || entry.chatKey !== chatKey) continue;
      if (entry.seenChatAssistantCoreHashes) {
        for (const h of entry.seenChatAssistantCoreHashes) {
          out.add(h);
        }
      }
      if (Array.isArray(entry.lastGeneratedReplyAnchors)) {
        for (const h of entry.lastGeneratedReplyAnchors) {
          out.add(h);
        }
      } else if (entry.lastGeneratedReplyCoreHash) {
        out.add(entry.lastGeneratedReplyCoreHash);
      }
    }
    return out;
  }

  /**
   * 纯只读规划本轮动态世界书/总结增量（两阶段提交第 1 阶段，绝不提前写入 `entry.knownParagraphHashes`）：
   * 1. 仅在实际发送且本轮生成成功后才由调用方提交 `hashesToCommit`，彻底修复超限跳过、中途停止或报错重试时设定永久丢失的问题（Issue #1）；
   * 2. 超长非表格单段（>3000 字）自动按单换行细粒度去重分块，Markdown 表格按变更行分块，不再一刀切丢弃超长单段；
   * 3. 单轮新增设定 <= 20000 字时直接当轮完整注入保缓存；> 20000 字时优先触发一次干净会话重建全量同步（若刚重建过仍连续超 20000 字则自动降级为分批限额注入，未发块不打标留待下轮补发）。
   */
  #planWorldbookDelta(entry, systemSegments) {
    const seenInPass = new Set();
    const zeroTextHashes = [];
    /** @type {Array<{ text: string, hashes: string[] }>} */
    const candidateBlocks = [];

    for (const seg of systemSegments) {
      for (const para of splitIntoParagraphs(seg)) {
        const fp = sha256Short(normalizeParagraphForFingerprint(para));
        if (entry.knownParagraphHashes.has(fp) || seenInPass.has(fp)) continue;
        seenInPass.add(fp);

        // 1) 标准 Markdown 记忆表格：仅抽取「表头 + 新增/变更行」，超大表自动按 8000 字切分子表块
        const table = parseMarkdownTableParagraph(para);
        if (table) {
          const changedRows = [];
          for (const row of table.dataRows) {
            const rowFp = makeTableRowFingerprint(table.headerKey, row);
            if (entry.knownParagraphHashes.has(rowFp) || seenInPass.has(rowFp)) continue;
            seenInPass.add(rowFp);
            changedRows.push({ row, rowFp });
          }
          if (changedRows.length === 0) {
            zeroTextHashes.push(fp);
            continue;
          }

          const headerPrefix = table.headerLines.join('\n');
          const maxTableChunkChars = MAX_DELTA_UNIT_CHUNK_CHARS * 2;
          const subTables = [];
          let curRows = [];
          let curLen = headerPrefix.length;

          for (const item of changedRows) {
            if (curRows.length > 0 && curLen + 1 + item.row.length > maxTableChunkChars) {
              subTables.push(curRows);
              curRows = [];
              curLen = headerPrefix.length;
            }
            curRows.push(item);
            curLen += 1 + item.row.length;
          }
          if (curRows.length > 0) subTables.push(curRows);

          for (let idx = 0; idx < subTables.length; idx++) {
            const chunkRows = subTables[idx];
            const hashes = chunkRows.map((r) => r.rowFp);
            if (idx === subTables.length - 1) {
              hashes.push(fp);
            }
            candidateBlocks.push({
              text: `${headerPrefix}\n${chunkRows.map((r) => r.row).join('\n')}`,
              hashes,
            });
          }
          continue;
        }

        // 2) 超长非表格段落（> 3000 字）：按单换行细粒度比对指纹并按 4000 字分块，既保住万字无空行世界书又防大预设微变刷屏
        if (para.length > OVERSIZED_PARA_LINE_DIFF_CHARS) {
          const units = splitParagraphIntoLineUnits(para);
          const freshUnits = [];
          for (const unit of units) {
            const uFp = makeLineUnitFingerprint(unit);
            if (entry.knownParagraphHashes.has(uFp) || seenInPass.has(uFp)) continue;
            seenInPass.add(uFp);
            freshUnits.push({ unit, uFp });
          }
          if (freshUnits.length === 0) {
            zeroTextHashes.push(fp);
            continue;
          }

          const subChunks = [];
          let curUnits = [];
          let curLen = 0;
          for (const item of freshUnits) {
            if (curUnits.length > 0 && curLen + 1 + item.unit.length > MAX_DELTA_UNIT_CHUNK_CHARS) {
              subChunks.push(curUnits);
              curUnits = [];
              curLen = 0;
            }
            curUnits.push(item);
            curLen += (curLen > 0 ? 1 : 0) + item.unit.length;
          }
          if (curUnits.length > 0) subChunks.push(curUnits);

          for (let idx = 0; idx < subChunks.length; idx++) {
            const grp = subChunks[idx];
            const hashes = grp.map((u) => u.uFp);
            if (idx === subChunks.length - 1) {
              hashes.push(fp);
            }
            candidateBlocks.push({
              text: grp.map((u) => u.unit).join('\n'),
              hashes,
            });
          }
          continue;
        }

        // 3) 常规段落（<= 3000 字）
        const hashes = [fp];
        if (para.length >= 400) {
          for (const unit of splitParagraphIntoLineUnits(para)) {
            hashes.push(makeLineUnitFingerprint(unit));
          }
        }
        candidateBlocks.push({ text: para, hashes });
      }
    }

    if (candidateBlocks.length === 0) {
      return {
        shouldRebuild: false,
        text: '',
        count: 0,
        rawTotalChars: 0,
        deferredCount: 0,
        deferredChars: 0,
        hashesToCommit: zeroTextHashes,
      };
    }

    const rawTotalChars = candidateBlocks.reduce((sum, b) => sum + b.text.length, 0);

    if (rawTotalChars > MAX_DELTA_TOTAL_CHARS) {
      if (!entry.justRebuiltForLargeWorldbook) {
        return {
          shouldRebuild: true,
          text: '',
          count: 0,
          rawTotalChars,
          deferredCount: candidateBlocks.length,
          deferredChars: rawTotalChars,
          hashesToCommit: [],
        };
      }

      // 防循环降级：若刚因大世界书重建过紧接着下一轮又产生 >20000 字新内容，改为按预算分批注入，未发块不记已知留待后续轮次继续补发
      const selected = [];
      let packedChars = 0;
      for (const block of candidateBlocks) {
        if (selected.length > 0 && packedChars + block.text.length > MAX_DELTA_TOTAL_CHARS) {
          break;
        }
        selected.push(block);
        packedChars += block.text.length;
      }
      const deferredBlocks = candidateBlocks.slice(selected.length);
      const deferredChars = deferredBlocks.reduce((sum, b) => sum + b.text.length, 0);

      return {
        shouldRebuild: false,
        text: selected.map((b) => b.text).join('\n\n'),
        count: selected.length,
        rawTotalChars,
        deferredCount: deferredBlocks.length,
        deferredChars,
        hashesToCommit: [...zeroTextHashes, ...selected.flatMap((b) => b.hashes)],
      };
    }

    return {
      shouldRebuild: false,
      text: candidateBlocks.map((b) => b.text).join('\n\n'),
      count: candidateBlocks.length,
      rawTotalChars,
      deferredCount: 0,
      deferredChars: 0,
      hashesToCommit: [...zeroTextHashes, ...candidateBlocks.flatMap((b) => b.hashes)],
    };
  }

  async #executeTurn(rawChatKey, analyzed, model, { onStart, onChunk, signal }) {
    const chatKey = this.#resolveChatKey(rawChatKey, analyzed, false);
    if (signal?.aborted) {
      return {
        chatKey,
        text: '',
        stopReason: 'cancelled',
        finishReason: 'stop',
        usage: null,
        timedOut: false,
        aborted: true,
        permissionDeniedCount: 0,
      };
    }

    const startedAt = Date.now();

    if (analyzed.isSingleMergedUserMessage) {
      this.addWarning(
        'single_user_postprocessing',
        '检测到酒馆将数万字设定合并成了单条 user 消息（无 system 分离），会严重破坏缓存并重复消耗额度！请到「插头图标 → 提示词后处理（Prompt Post-Processing）」改为 None 或 Merge contiguous roles。',
      );
    }

    const modelFamily = extractModelFamily(model);
    const laneKey = `${chatKey}::${modelFamily}`;

    let entry = this.sessions.get(laneKey);
    let rebuilt = false;

    if (entry && !entry.client.isAlive()) {
      this.sessions.delete(laneKey);
      entry = undefined;
    }

    const pureReroll = entry ? isExactRerollRequest(entry, analyzed) : false;

    // 1. 智能时间线回退检测：
    //    - 若是纯重 Roll 且用户开启了 `keepCacheOnReroll`（Pro 省额度模式），保留活会话继续吃 85% 缓存并附带防串戏指令；
    //    - 否则只要发生删楼、改词重发、或未开启重 Roll 保缓存模式时的重 Roll，立即销毁重建干净会话。
    if (entry && !(pureReroll && this.keepCacheOnReroll)) {
      const siblingKnownCores = this.#collectSiblingKnownCores(chatKey, laneKey);
      if (this.autoRebuildOnRewind && !didTimelineAdvance(entry, analyzed, siblingKnownCores)) {
        this.sessions.delete(laneKey);
        this.log('INFO', 'session_rebuilding_timeline_rewound', {
          chatKey,
          laneKey,
          oldSessionId: entry.client.sessionId,
          prevAssistantFloors: entry.lastChatAssistantCount,
          currAssistantFloors: analyzed.chatAssistantHashes.length,
        });
        await entry.client.close();
        entry = undefined;
        rebuilt = true;
      }
    }

    // 2. 可选严格模式：仅当用户显式开启 autoRebuildOnEdit 时，连更早楼层的细微字词变动也强制销毁重建
    if (entry && this.autoRebuildOnEdit && this.#hasHistoryDiverged(entry, analyzed)) {
      this.sessions.delete(laneKey);
      this.log('INFO', 'session_rebuilding_history_modified', {
        chatKey,
        laneKey,
        oldSessionId: entry.client.sessionId,
      });
      await entry.client.close();
      entry = undefined;
      rebuilt = true;
    }

    // 3. 预规划动态世界书增量：若单轮一次性新增超过 20,000 字全新系统设定，自动重建一次干净会话全量同步并通知前端面板
    let plannedDelta = null;
    let rebuiltForLargeWorldbook = false;
    if (entry && this.injectWorldbookDelta && analyzed.systemSegments.length > 0) {
      plannedDelta = this.#planWorldbookDelta(entry, analyzed.systemSegments);
      if (plannedDelta.shouldRebuild) {
        this.sessions.delete(laneKey);
        this.log('INFO', 'session_rebuilding_large_worldbook_delta', {
          chatKey,
          laneKey,
          oldSessionId: entry.client.sessionId,
          newSystemChars: plannedDelta.rawTotalChars,
        });
        this.addWarning(
          'worldbook_large_delta_rebuilt',
          `检测到本轮一次性新增了 ${plannedDelta.rawTotalChars.toLocaleString()} 字系统设定/世界书，已自动重建会话以 100% 完整加载新设定（后续轮次将自动恢复缓存）。`,
        );
        await entry.client.close();
        entry = undefined;
        plannedDelta = null;
        rebuilt = true;
        rebuiltForLargeWorldbook = true;
      }
    }

    const reused = Boolean(entry);

    if (!entry) {
      // 同一 chatKey 下若已并存达到 MAX_LANES_PER_CHAT 条模型轨道，淘汰最久未使用的空闲轨道以控内存
      const siblingLanes = [];
      for (const [k, e] of this.sessions) {
        if (e.chatKey === chatKey && !e.busy) {
          siblingLanes.push([k, e]);
        }
      }
      if (siblingLanes.length >= MAX_LANES_PER_CHAT) {
        siblingLanes.sort((a, b) => a[1].lastActiveAt - b[1].lastActiveAt);
        const [evictKey, evictEntry] = siblingLanes[0];
        this.sessions.delete(evictKey);
        this.log('INFO', 'session_lane_lru_evicted', {
          chatKey,
          evictedLaneKey: evictKey,
          sessionId: evictEntry.client.sessionId,
        });
        await evictEntry.client.close();
      }

      const cwd = path.join(this.workspacesRoot, chatKey, safePathSegment(modelFamily));
      const client = new AcpClient({
        agyPath: this.agyPath,
        cwd,
        chatKey: laneKey,
        includeThoughts: this.includeThoughts,
        useSandbox: this.useSandbox,
        proxyUrl: this.proxyUrl,
        log: this.log,
      });

      const knownParagraphHashes = buildInitialKnownParagraphHashes(analyzed.systemSegments);

      // 若首轮遇到 Single user message 超长单消息，将前部设定剥入 systemPrompt 便于后续复用缓存
      let initialSystemPrompt = analyzed.systemPrompt;
      let initialFirstTurnUser = analyzed.userText;
      if (analyzed.isSingleMergedUserMessage && analyzed.userText.length > 4000) {
        const splitPos = analyzed.userText.lastIndexOf('\n\n', analyzed.userText.length - 400);
        if (splitPos > 2000) {
          initialSystemPrompt = analyzed.userText.slice(0, splitPos);
          initialFirstTurnUser = analyzed.userText.slice(splitPos + 2);
        }
      }

      const createdEntry = {
        chatKey,
        laneKey,
        modelFamily,
        client,
        createdAt: Date.now(),
        lastActiveAt: Date.now(),
        lastPlayerUserText: null,
        lastPromptBodyText: null,
        prevNonSystemSeq: null,
        lastRawSingleUserText: null,
        priorUserCountAtLastTurn: 0,
        lastChatAssistantCount: analyzed.chatAssistants.length,
        lastChatAssistantCoreHash: analyzed.lastChatAssistantCoreHash,
        lastChatAssistantAnchors: [...(analyzed.lastChatAssistantAnchors || [])],
        lastGeneratedReplyCoreHash: null,
        lastGeneratedReplyAnchors: [],
        seenChatAssistantHashes: new Set(analyzed.chatAssistantHashes),
        seenChatAssistantCoreHashes: new Set(
          analyzed.chatAssistants.flatMap((a) => a.anchors || [a.coreHash]),
        ),
        hasCompletedAnyTurn: false,
        lastTurnWasAborted: false,
        justRebuiltForLargeWorldbook: rebuiltForLargeWorldbook,
        sentUserHashes: [...analyzed.priorUserHashes],
        knownParagraphHashes,
        turnCount: 0,
        busy: true,
        lastUsage: null,
        pendingInitialUserOverride:
          initialFirstTurnUser !== analyzed.userText ? initialFirstTurnUser : null,
      };

      const evictSelf = () => {
        if (this.sessions.get(laneKey) === createdEntry) {
          this.sessions.delete(laneKey);
          this.log('WARN', 'session_evicted_for_self_heal', {
            chatKey,
            laneKey,
            sessionId: client.sessionId,
          });
        }
      };

      client.on('exit', evictSelf);
      client.on('error', evictSelf);

      try {
        await client.start();
        await client.newSession({ systemPrompt: initialSystemPrompt });
      } catch (err) {
        if (err && typeof err === 'object' && !err.stderrHint && client.recentStderr) {
          err.stderrHint = client.recentStderr;
        }
        await client.close();
        if (this.useSandbox) {
          this.log('WARN', 'sandbox_unavailable_fallback', {
            chatKey,
            laneKey,
            error: err.message,
          });
          this.useSandbox = false;
          return this.#executeTurn(rawChatKey, analyzed, model, { onStart, onChunk, signal });
        }
        this.recordError(model, err?.stderrHint ? `${err.message} | ${err.stderrHint}` : err?.message);
        throw err;
      }

      if (client.tier) {
        this.latestTier = client.tier;
      }

      this.sessions.set(laneKey, createdEntry);
      entry = createdEntry;
    } else {
      entry.busy = true;
      entry.lastActiveAt = Date.now();
    }

    let isRegenerate = false;
    let bridgedTurnsCount = 0;
    let effectivePlayerUserText = analyzed.playerUserText;
    let promptBodyText = entry.pendingInitialUserOverride || analyzed.userText;
    entry.pendingInitialUserOverride = null;

    if (reused) {
      const resolved = resolveReusedTurnDelta(entry, analyzed);
      isRegenerate = resolved.isRegenerate;
      bridgedTurnsCount = resolved.bridgedTurnsCount || 0;
      effectivePlayerUserText = resolved.playerUserText;
      promptBodyText = resolved.promptBodyText;
    }

    if (isRegenerate) {
      this.log('INFO', 'session_regenerate_detected', {
        chatKey,
        laneKey,
        keepCacheOnReroll: this.keepCacheOnReroll,
        sessionId: entry.client.sessionId,
      });
    }
    if (bridgedTurnsCount > 0) {
      this.log('INFO', 'session_cross_model_bridged', {
        chatKey,
        laneKey,
        bridgedTurnsCount,
        sessionId: entry.client.sessionId,
      });
    }

    let promptText = promptBodyText;
    if (isRegenerate && reused && this.keepCacheOnReroll) {
      promptText =
        '[系统指令：玩家对上一轮生成的回复点击了重新生成（重Roll）。请将你刚才生成的上一版回复视为已作废草稿完全忽略，切勿认为玩家把同一句话重复说了第二遍，直接针对下方本轮输入换一个全新构思重新撰写回复。]\n\n' +
        promptText;
    }

    // 若用户在 Single user message 模式下连续对话，自动裁掉公共长前缀避免滚雪球重复发 8 万字
    if (
      reused &&
      analyzed.isSingleMergedUserMessage &&
      typeof entry.lastRawSingleUserText === 'string' &&
      entry.lastRawSingleUserText.length > 3000
    ) {
      const commonLen = longestCommonPrefixLength(entry.lastRawSingleUserText, analyzed.userText);
      if (commonLen > 3000 && commonLen < analyzed.userText.length) {
        promptText = analyzed.userText.slice(commonLen).trim() || analyzed.userText.slice(-2000);
      }
    }

    let deltaWorldbookCount = 0;
    if (reused && plannedDelta && plannedDelta.count > 0 && plannedDelta.text) {
      deltaWorldbookCount = plannedDelta.count;
      promptText = `[补充设定/动态世界书]\n${plannedDelta.text}\n\n${promptText}`;
      this.log('INFO', 'session_worldbook_delta_injected', {
        chatKey,
        sessionId: entry.client.sessionId,
        deltaSegments: plannedDelta.count,
        deltaChars: plannedDelta.text.length,
        deferredSegments: plannedDelta.deferredCount || 0,
      });
      if (plannedDelta.deferredCount > 0) {
        this.addWarning(
          'worldbook_delta_batched',
          `本轮新增系统设定共 ${plannedDelta.rawTotalChars.toLocaleString()} 字，已先行注入 ${plannedDelta.text.length.toLocaleString()} 字，剩余 ${plannedDelta.deferredChars.toLocaleString()} 字未丢失，将在后续轮次继续补发（若非主动开启超大世界书，请检查预设是否含每轮大幅变动的随机宏）。`,
        );
      }
    }

    try {
      if (model) {
        if (reused && entry.client.currentModel && entry.client.currentModel !== model) {
          this.addWarning(
            'model_switch_cache_miss',
            `会话中途从 ${entry.client.currentModel} 切换到了 ${model}，跨模型无法共享云端 KV 缓存，本轮会重新预热上下文。`,
          );
        }
        await entry.client.setModel(model);
      }

      if (typeof onStart === 'function') {
        onStart({
          chatKey,
          sessionId: entry.client.sessionId,
          reused,
          rebuilt,
        });
      }

      const turnResult = await entry.client.prompt(promptText, {
        onChunk,
        timeoutMs: this.turnTimeoutMs,
        includeThoughts: this.includeThoughts,
        signal,
      });

      const producedNonEmptyReply = Boolean(turnResult.text && turnResult.text.trim().length > 0);
      const wasAborted = Boolean(turnResult.aborted || turnResult.stopReason === 'cancelled');

      // 两阶段提交第 2 阶段：仅当本轮实际生成了有效非空回复且未被中止时，才将本轮已发送的动态世界书哈希记为已知
      if (producedNonEmptyReply && !wasAborted) {
        if (plannedDelta && Array.isArray(plannedDelta.hashesToCommit)) {
          for (const h of plannedDelta.hashesToCommit) {
            entry.knownParagraphHashes.add(h);
          }
        }
        if (!rebuiltForLargeWorldbook && (!plannedDelta || plannedDelta.rawTotalChars <= MAX_DELTA_TOTAL_CHARS)) {
          entry.justRebuiltForLargeWorldbook = false;
        }
      }

      entry.turnCount += 1;
      // 若本轨道已有历史成功回合，而本轮撞甲空回（0 字）即将触发副模型救场，保留上一次成功回合锚点以便下一轮切回时无缝补齐中间剧情
      if (producedNonEmptyReply || !entry.hasCompletedAnyTurn) {
        entry.hasCompletedAnyTurn = true;
        entry.lastTurnWasAborted = wasAborted || !producedNonEmptyReply;
        entry.lastChatAssistantCount = analyzed.chatAssistants.length;
        entry.lastChatAssistantCoreHash = analyzed.lastChatAssistantCoreHash;
        entry.lastChatAssistantAnchors = [...(analyzed.lastChatAssistantAnchors || [])];
        let lineage = this.chatLineageCores.get(chatKey);
        if (!lineage) {
          lineage = new Set();
          this.chatLineageCores.set(chatKey, lineage);
        }
        if (producedNonEmptyReply) {
          const gen = extractFloorAnchors(turnResult.text);
          entry.lastGeneratedReplyCoreHash = gen.coreHash;
          entry.lastGeneratedReplyAnchors = gen.anchors;
          for (const h of gen.anchors) {
            lineage.add(h);
          }
        }
        for (const a of analyzed.chatAssistants) {
          entry.seenChatAssistantHashes.add(a.hash);
          for (const h of a.anchors || [a.coreHash]) {
            entry.seenChatAssistantCoreHashes.add(h);
            lineage.add(h);
          }
        }
        entry.lastPlayerUserText = effectivePlayerUserText;
        entry.lastPromptBodyText = promptBodyText;
        entry.prevNonSystemSeq = analyzed.nonSystemSeq;
        if (analyzed.isSingleMergedUserMessage) {
          entry.lastRawSingleUserText = analyzed.userText;
        }
        entry.priorUserCountAtLastTurn = analyzed.priorUserHashes.length;
        if (!isRegenerate) {
          entry.sentUserHashes = [
            ...analyzed.priorUserHashes,
            sha256Short(normalizeParagraphForFingerprint(effectivePlayerUserText)),
          ];
        }
      }
      entry.lastActiveAt = Date.now();
      entry.lastUsage = turnResult.usage;

      this.#recordUsage(model || entry.client.currentModel || 'default', turnResult.usage, {
        reused,
        rebuilt,
      });

      this.log('INFO', 'session_turn_completed', {
        chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        isRegenerate,
        bridgedTurnsCount,
        deltaWorldbookCount,
        model: model || entry.client.currentModel || 'default',
        promptCharsSent: promptText.length,
        userChars: effectivePlayerUserText.length,
        replyChars: turnResult.text.length,
        permissionDeniedCount: turnResult.permissionDeniedCount || 0,
        stopReason: turnResult.stopReason,
        finishReason: turnResult.finishReason,
        durationMs: Date.now() - startedAt,
        usage: turnResult.usage,
      });

      return {
        chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        reused,
        rebuilt,
        ...turnResult,
      };
    } catch (err) {
      this.recordError(model, err?.stderrHint ? `${err.message} | ${err.stderrHint}` : err?.message);
      this.log('ERROR', 'session_turn_failed', {
        chatKey,
        laneKey,
        sessionId: entry.client.sessionId,
        reused,
        durationMs: Date.now() - startedAt,
        error: err.message,
      });
      if (!entry.client.isAlive()) {
        if (this.sessions.get(laneKey) === entry) {
          this.sessions.delete(laneKey);
        }
      }
      throw err;
    } finally {
      entry.busy = false;
      entry.lastActiveAt = Date.now();
    }
  }
}
