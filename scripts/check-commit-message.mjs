#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TRAILER_KEYS = new Set([
  'co-authored-by',
  'co-author',
  'signed-off-by',
  'authored-by',
  'generated-by',
  'generated-with',
  'assisted-by',
  'created-by',
  'written-by',
  'reviewed-by',
  'tested-by',
])
const AI_TRAILER_ALWAYS = new Set(['ai-generated', 'ai-generated-by', 'ai-assisted', 'ai-assisted-by'])

const AGENT_WORDS = new Set([
  'claude',
  'anthropic',
  'codex',
  'openai',
  'chatgpt',
  'gpt',
  'copilot',
  'cursor',
  'devin',
  'cognition',
  'gemini',
  'jules',
  'antigravity',
  'aider',
  'windsurf',
  'codeium',
  'amp',
  'opencode',
  'openhands',
  'qwen',
  'deepseek',
  'kimi',
  'glm',
  'zcode',
  'grok',
  'cline',
  'roo',
  'trae',
  'augment',
  'commandcode',
  'ai',
  'llm',
])
const QUALIFIERS = new Set([
  'code',
  'cli',
  'agent',
  'ai',
  'bot',
  'opus',
  'sonnet',
  'haiku',
  'fable',
  'pro',
  'max',
  'mini',
  'flash',
  'assistant',
  'swe',
  'integration',
  'plus',
  'ultra',
  'turbo',
  'preview',
  'beta',
  'model',
  'team',
  'llm',
  'x',
])

function tokens(text) {
  return text
    .toLowerCase()
    .replace(/github\s+copilot/g, 'copilot')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\[[^\]]*\]/g, ' bot ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

function isQualifier(token) {
  return AGENT_WORDS.has(token) || QUALIFIERS.has(token) || /^\d/.test(token)
}

export function isAgentName(raw) {
  const parts = tokens(raw)
  if (!parts.length || !AGENT_WORDS.has(parts[0])) return false
  return parts.slice(1).every(isQualifier)
}

function isAgentEmail(email) {
  const at = email.lastIndexOf('@')
  if (at < 0) return false
  const local = email.slice(0, at).toLowerCase()
  const domain = email.slice(at + 1).toLowerCase()
  if (
    /^(anthropic\.com|openai\.com|cursor\.com|cognition\.ai|devin\.ai|aider\.chat|codeium\.com|windsurf\.com)$/.test(
      domain,
    )
  )
    return true
  if (
    domain.endsWith('noreply.github.com') &&
    /^(?:\d+\+)?(?:copilot|(?:copilot|devin|google-labs-jules|claude|codex|chatgpt|openai|gemini|cursor)[\w-]*\[bot\]|copilot-swe-agent)$/.test(
      local,
    )
  )
    return true
  return false
}

function checkTrailer(line) {
  const m = line.match(/^\s*#*\s*([A-Za-z][A-Za-z0-9-]*):\s*(\S.*)$/)
  if (!m) return false
  const key = m[1].toLowerCase()
  if (AI_TRAILER_ALWAYS.has(key)) return true
  if (!(TRAILER_KEYS.has(key) || key.startsWith('ai-'))) return false
  const value = m[2]
  const emailMatch = value.match(/<([^<>\s]+@[^<>\s]+)>/) || value.match(/(?:^|\s)([^\s<]+@[^\s>]+)/)
  if (emailMatch && isAgentEmail(emailMatch[1])) return true
  const name = value.replace(/<[^<>]*>/g, ' ').replace(/\S+@\S+/g, ' ')
  return isAgentName(name)
}

function agentishText(text) {
  const cleaned = text.replace(/\[([^\]]*)\]\([^)]*\)/g, ' $1 ').replace(/https?:\/\/\S+/g, ' ')
  return isAgentName(cleaned)
}

function onlyQualifierTail(text) {
  const cleaned = text.replace(/https?:\/\/\S+/g, ' ')
  return tokens(cleaned).every(isQualifier)
}

const ENGLISH_ATTRIBUTION =
  /^(?:generated|created|written|authored|co-authored|made|built|assisted|powered|implemented)\s+(?:with|by|using|via)\s+(.+)$/i
const CHINESE_ATTRIBUTION =
  /^(?:由|使用|通过)\s*(.+?)\s*(?:生成|编写|创建|撰写|协助|辅助|完成|制作|构建)(?:完成|编写|生成)?[\s\p{P}\p{S}]*$/u
const AI_STANDALONE =
  /^ai[-\s]?(?:generated|created|written|assisted|生成|编写|创建)(?![\p{L}\p{N}])\s*(.*)$/iu

function checkAttribution(line) {
  const stripped = line.replace(/^[\s\p{P}\p{S}]+/u, '')
  if (!stripped) return false
  const english = stripped.match(ENGLISH_ATTRIBUTION)
  if (english && agentishText(english[1])) return true
  const chinese = stripped.match(CHINESE_ATTRIBUTION)
  if (chinese && agentishText(chinese[1])) return true
  const standalone = stripped.match(AI_STANDALONE)
  if (standalone && onlyQualifierTail(standalone[1])) return true
  return false
}

const SCISSORS = /^\s*#?\s*-{4,}\s*>8\s*-{4,}\s*$/

export function findAiAttribution(message) {
  const out = []
  const lines = message.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (SCISSORS.test(line)) break
    if (!line.trim()) continue
    if (checkTrailer(line) || checkAttribution(line)) out.push({ line: i + 1, text: line })
  }
  return out
}

const self = realpathSync(fileURLToPath(import.meta.url))
const invoked = process.argv[1] ? realpathSync(process.argv[1]) : ''
if (invoked && invoked === self) {
  const file = process.argv[2]
  if (!file) {
    console.error('usage: node scripts/check-commit-message.mjs <commit-message-file>')
    process.exit(2)
  }
  const hits = findAiAttribution(readFileSync(file, 'utf8'))
  if (hits.length) {
    for (const hit of hits) console.error(`line ${hit.line}: ${hit.text}`)
    console.error(
      '\ncommit messages must not carry AI attribution: remove AI trailers ' +
        '(Co-authored-by/Generated-by/…) and "Generated with …" lines.',
    )
    process.exit(1)
  }
}
