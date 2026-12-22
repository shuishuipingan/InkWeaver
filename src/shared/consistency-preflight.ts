import type { BlueprintBridge } from './blueprint-bridge-fields'
import { factAppliesAtChapter, type FinalizedContinuityProjection } from './finalized-continuity'

export interface ConsistencyExemption {
  stableFactKey: string
  reason: string
  revoked: boolean
}

export type ConsistencyFindingCertainty = 'conflict' | 'suspected' | 'insufficient'

export interface ConsistencyFinding {
  stableFactKey: string
  severity: 'warning'
  certainty: ConsistencyFindingCertainty
  sourceChapter: number
  evidence: string
  issue: { zhCN: string; enUS: string }
  suggestion: { zhCN: string; enUS: string }
}

export interface ReviewLike {
  summary?: string
  items?: Array<Record<string, unknown>>
  [key: string]: unknown
}

export interface BlueprintForPreflight extends BlueprintBridge {
  chapterNumber: number
  title: string
  role: string
  purpose: string
  keyEvents: string
  characters: string[]
  suspenseHook: string
  userGuidance: string
  notes: string
}

function normalizedKeyPart(value: string): string {
  return value.trim().replace(/\s+/gu, ' ')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function fnv1a64(identity: string): string {
  let hash = 0xcbf29ce484222325n
  for (const character of identity) {
    hash ^= BigInt(character.codePointAt(0) ?? 0)
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, '0')
}

function isExplicitTerminalSubject(statement: string, entity: string): boolean {
  const subject = escapeRegExp(entity)
  const divider = String.raw`[\s|:：,，、—-]*`
  const chinese = new RegExp(
    `${subject}${divider}(?:(?:已经|已|被确认(?:为)?|被证实(?:为)?)${divider})?(?:死亡|身亡|牺牲|去世)`,
    'u',
  )
  const english = new RegExp(
    String.raw`${subject}[\s|:,-]+(?:(?:is|was|has(?: been)?)\s+)?(?:dead|died|deceased)\b`,
    'iu',
  )
  return chinese.test(statement) || english.test(statement)
}

function explicitLocation(statement: string, entity: string): string | undefined {
  const subject = escapeRegExp(entity)
  const match = new RegExp(
    String.raw`${subject}.{0,24}?(?:位于|在|处于)\s*([^，。；,.;\n]+)`,
    'u',
  ).exec(statement)
  return match?.[1]?.trim() || undefined
}

function explicitHeldItem(statement: string, entity: string): string | undefined {
  const subject = escapeRegExp(entity)
  const match = new RegExp(
    String.raw`${subject}.{0,20}?(?:持有|拥有|拿着|握着|获得|得到)\s*([^，。；,.;\n]+?)(?=[，。；,.;\n]|走进|走向|进入|离开|回到|来到|$)`,
    'u',
  ).exec(statement)
  return match?.[1]?.trim() || undefined
}

function explicitStoryDay(statement: string, entity: string): number | undefined {
  const subject = escapeRegExp(entity)
  const match = new RegExp(
    String.raw`(?:第\s*(\d+)\s*天|day\s*(\d+)).{0,24}?${subject}|${subject}.{0,24}?(?:第\s*(\d+)\s*天|day\s*(\d+))`,
    'iu',
  ).exec(statement)
  const value = match?.slice(1).find(Boolean)
  const day = value ? Number(value) : NaN
  return Number.isSafeInteger(day) && day > 0 ? day : undefined
}

function explicitKnowledge(statement: string, entity: string): string | undefined {
  const subject = escapeRegExp(entity)
  const match = new RegExp(
    String.raw`${subject}.{0,20}?(?:知道|得知|获悉|听说)\s*[“"「]?([^，。；,.;”"」\n]+)`,
    'u',
  ).exec(statement)
  return match?.[1]?.trim() || undefined
}

const HOSTILE_RELATION_PATTERN = /(?:决裂|反目|死敌|仇敌|宿敌|敌对|断绝关系|彻底翻脸|不共戴天|撕破脸|\b(?:enemies?|hostile|estranged|bitter rivals?|sworn foes?)\b)/iu
const COOPERATIVE_RELATION_PATTERN = /(?:结盟|联手|合作|并肩|重归于好|握手言和|同盟|并肩作战|\b(?:ally|allies|allied|team up|cooperate|reconcile|join forces)\b)/iu

function isExempted(activeExemptions: ReadonlySet<string>, scopedKey: string, ...legacyKeys: string[]): boolean {
  if (activeExemptions.has(scopedKey)) return true
  return legacyKeys.some(key => activeExemptions.has(key))
}

export function exemptionChapterFromKey(stableFactKey: string): number | null {
  const missingMatch = /^missing:state:(\d+):/u.exec(stableFactKey)
  if (missingMatch) return Number(missingMatch[1])
  const scopedMatch = /:ch:(\d+)$/u.exec(stableFactKey)
  if (scopedMatch) return Number(scopedMatch[1])
  const mustAvoidMatch = /^mustavoid:(\d+):/u.exec(stableFactKey)
  if (mustAvoidMatch) return Number(mustAvoidMatch[1])
  return null
}

export function continuityStableFactKey(fact: {
  category: string
  sourceChapter: number
  entities: string[]
  statement: string
}): string {
  const identity = [
    fact.category,
    fact.sourceChapter,
    fact.entities.map(normalizedKeyPart).sort().join(','),
    normalizedKeyPart(fact.statement),
  ].join(':')
  return `fact:${fnv1a64(identity)}`
}

function parseMustAvoidSubjects(mustAvoid: string): Array<{ clause: string; subject: string }> {
  const results: Array<{ clause: string; subject: string }> = []
  const clauses = mustAvoid.split(/[；;。\n]+/u).map(part => part.trim()).filter(Boolean)
  for (const clause of clauses) {
    const zhAppear = /(?:不要|不得|禁止|切勿)(?:让|写|安排)?\s*([^，,。；;\s]{1,12}?)\s*(?:出场|露面|现身|出现|登场)/u.exec(clause)
    if (zhAppear?.[1]) { results.push({ clause, subject: zhAppear[1].trim() }); continue }
    const zhNoAppear = /^([^，,。；;\s]{1,12}?)\s*(?:本章)?(?:不露面|不出场|不现身|不登场)/u.exec(clause)
    if (zhNoAppear?.[1]) { results.push({ clause, subject: zhNoAppear[1].trim() }); continue }
    const zhReveal = /(?:不要|不得|禁止|切勿)(?:揭示|透露|说出|写出|剧透)\s*([^，,。；;]{2,24})/u.exec(clause)
    if (zhReveal?.[1]) { results.push({ clause, subject: zhReveal[1].trim() }); continue }
    const enAppear = /\b(?:do not|don't|must not|never)\s+(?:let|have|show|include|mention|reveal)\s+([^,.;\n]{2,28})/iu.exec(clause)
    if (enAppear?.[1]) { results.push({ clause, subject: enAppear[1].trim() }) }
  }
  return results
}

export function findMustAvoidConflicts(
  blueprint: BlueprintForPreflight,
  exemptions: readonly ConsistencyExemption[],
): ConsistencyFinding[] {
  const raw = blueprint.mustAvoid?.trim()
  if (!raw) return []
  const activeExemptions = new Set(
    exemptions.filter(exemption => !exemption.revoked).map(exemption => exemption.stableFactKey),
  )
  const plannedText = [blueprint.purpose, blueprint.keyEvents, blueprint.suspenseHook].filter(Boolean).join('。')
  const characters = new Set(blueprint.characters.map(normalizedKeyPart).filter(Boolean))
  const findings: ConsistencyFinding[] = []
  for (const { clause, subject } of parseMustAvoidSubjects(raw)) {
    const normalizedSubject = normalizedKeyPart(subject)
    if (!normalizedSubject) continue
    const isCharacterScheduled = characters.has(normalizedSubject)
    const mentionedInPlan = plannedText.toLowerCase().includes(normalizedSubject.toLowerCase())
    if (!isCharacterScheduled && !mentionedInPlan) continue
    const stableFactKey = `mustavoid:${blueprint.chapterNumber}:${fnv1a64(normalizedKeyPart(clause))}`
    if (activeExemptions.has(stableFactKey)) continue
    findings.push({
      stableFactKey,
      severity: 'warning',
      certainty: 'suspected',
      sourceChapter: blueprint.chapterNumber,
      evidence: clause,
      issue: {
        zhCN: `蓝图自相矛盾：「本章不要写」要求“${clause}”，但当前蓝图内容或出场名单仍涉及“${normalizedSubject}”。`,
        enUS: `Blueprint self-conflict: "Keep out of this chapter" says "${clause}", yet the current blueprint or cast still includes "${normalizedSubject}".`,
      },
      suggestion: {
        zhCN: '调整蓝图正文/出场名单，或确认这是刻意反差并保存安排。',
        enUS: 'Update the blueprint fields or cast list, or record this as an intentional arrangement.',
      },
    })
  }
  return findings
}

/**
 * Low-cost, deterministic preflight. Every emitted finding carries the target
 * chapter in its stableFactKey so the same character/fact in different chapters
 * never collides (preventing duplicate rows, input bleed, and cross-chapter
 * dismissal), while legacy un-scoped exemptions remain honored.
 * Findings are evidence, never a writing prohibition.
 */
export function findBlueprintContinuityRisks(
  projections: readonly FinalizedContinuityProjection[],
  blueprint: BlueprintForPreflight,
  exemptions: readonly ConsistencyExemption[],
): ConsistencyFinding[] {
  const activeExemptions = new Set(
    exemptions.filter(exemption => !exemption.revoked).map(exemption => exemption.stableFactKey),
  )
  const chapterNumber = blueprint.chapterNumber
  const characters = new Set(blueprint.characters.map(normalizedKeyPart).filter(Boolean))
  const blueprintText = [blueprint.purpose, blueprint.keyEvents, blueprint.startState, blueprint.endState].filter(Boolean).join('。')
  const seenKeys = new Set<string>()
  const findings: ConsistencyFinding[] = []

  const push = (finding: ConsistencyFinding) => {
    if (seenKeys.has(finding.stableFactKey)) return
    seenKeys.add(finding.stableFactKey)
    findings.push(finding)
  }

  for (const projection of projections) {
    for (const fact of projection.facts ?? []) {
      if (!factAppliesAtChapter(fact, chapterNumber)) continue
      if (fact.category !== 'character-state' && fact.category !== 'timeline' && (fact.category as string) !== 'relationship') continue
      const baseKey = continuityStableFactKey(fact)
      const entities = fact.entities.map(normalizedKeyPart).filter(Boolean)
      const scheduledEntities = [...new Set(entities.filter(entity => characters.has(entity)))]

      if (fact.category === 'character-state') {
        const deadSubject = scheduledEntities.find(entity => isExplicitTerminalSubject(fact.statement, entity))
        if (deadSubject) {
          const scopedKey = `${baseKey}:ch:${chapterNumber}`
          if (!isExempted(activeExemptions, scopedKey, baseKey)) {
            push({
              stableFactKey: scopedKey,
              severity: 'warning',
              certainty: 'conflict',
              sourceChapter: fact.sourceChapter,
              evidence: fact.evidence,
              issue: {
                zhCN: `已定稿事实记录“${deadSubject}”处于死亡终态，但当前蓝图仍将其列为出场角色。`,
                enUS: `Finalized facts record “${deadSubject}” as dead, but the current blueprint still schedules the character to appear.`,
              },
              suggestion: {
                zhCN: '调整蓝图，或说明这是回忆、幻象等刻意安排。',
                enUS: 'Adjust the blueprint, or record an intentional device such as a flashback or vision.',
              },
            })
          }
          continue
        }
      }

      const factText = `${fact.statement}。${fact.evidence}`
      if (scheduledEntities.length >= 2 && HOSTILE_RELATION_PATTERN.test(factText) && COOPERATIVE_RELATION_PATTERN.test(blueprintText)) {
        const pair = [...scheduledEntities].slice(0, 2).sort()
        const legacyRelKey = `${baseKey}:relation:${pair[0]}:${pair[1]}`
        const scopedRelKey = `${legacyRelKey}:ch:${chapterNumber}`
        if (!isExempted(activeExemptions, scopedRelKey, legacyRelKey, baseKey)) {
          push({
            stableFactKey: scopedRelKey,
            severity: 'warning',
            certainty: 'suspected',
            sourceChapter: fact.sourceChapter,
            evidence: fact.evidence,
            issue: {
              zhCN: `关系状态疑似冲突：已定稿事实记录“${pair[0]}”与“${pair[1]}”处于对立/决裂状态，但当前蓝图安排双方合作或和解。`,
              enUS: `Possible relationship conflict: finalized facts record “${pair[0]}” and “${pair[1]}” as hostile or estranged, while the current blueprint schedules cooperation or reconciliation.`,
            },
            suggestion: {
              zhCN: '补充促使关系缓和的转折，或确认这是刻意安排。',
              enUS: 'Add the turning point behind the truce, or confirm this is intentional.',
            },
          })
        }
      }

      if (fact.category === 'timeline') {
        for (const entity of scheduledEntities) {
          const finalizedDay = explicitStoryDay(factText, entity)
          const blueprintDay = explicitStoryDay(blueprintText, entity)
          if (finalizedDay === undefined || blueprintDay === undefined || finalizedDay === blueprintDay) continue
          const legacyKey = `${baseKey}:day:${entity}`
          const scopedKey = `${legacyKey}:ch:${chapterNumber}`
          if (isExempted(activeExemptions, scopedKey, legacyKey, baseKey)) continue
          push({
            stableFactKey: scopedKey,
            severity: 'warning',
            certainty: 'conflict',
            sourceChapter: fact.sourceChapter,
            evidence: fact.evidence,
            issue: {
              zhCN: `时间线冲突：定稿事实将“${entity}”置于第${finalizedDay}天，但当前蓝图写为第${blueprintDay}天。`,
              enUS: `Timeline conflict: finalized facts place “${entity}” on story day ${finalizedDay}, but the current blueprint says day ${blueprintDay}.`,
            },
            suggestion: {
              zhCN: '补充时间跳转或调整蓝图日期。',
              enUS: 'Add the time transition or adjust the blueprint day.',
            },
          })
        }
        continue
      }

      if (fact.category !== 'character-state') continue

      for (const entity of scheduledEntities) {
        const knownSecret = explicitKnowledge(factText, entity)
        if (knownSecret) {
          for (const other of blueprint.characters.map(normalizedKeyPart).filter(Boolean)) {
            if (other === entity || entities.includes(other)) continue
            const blueprintSecret = explicitKnowledge(blueprintText, other)
            if (!blueprintSecret || normalizedKeyPart(blueprintSecret) !== normalizedKeyPart(knownSecret)) continue
            const legacyKey = `${baseKey}:knowledge:${entity}:${other}`
            const scopedKey = `${legacyKey}:ch:${chapterNumber}`
            if (isExempted(activeExemptions, scopedKey, legacyKey, baseKey)) continue
            push({
              stableFactKey: scopedKey,
              severity: 'warning',
              certainty: 'conflict',
              sourceChapter: fact.sourceChapter,
              evidence: fact.evidence,
              issue: {
                zhCN: `知情范围冲突：当前证据只证明“${entity}”得知“${knownSecret}”，但蓝图直接让“${other}”知情。`,
                enUS: `Knowledge-boundary conflict: evidence only proves “${entity}” learned “${knownSecret}”, but the blueprint gives that knowledge to “${other}”.`,
              },
              suggestion: {
                zhCN: '补充该角色获知秘密的事件，或调整蓝图中的信息状态。',
                enUS: 'Add how this character learned the secret, or adjust the blueprint knowledge state.',
              },
            })
          }
        }
        const finalizedLocation = explicitLocation(fact.statement, entity)
        const blueprintLocation = explicitLocation(blueprintText, entity)
        if (finalizedLocation && blueprintLocation && finalizedLocation !== blueprintLocation) {
          const legacyKey = `${baseKey}:location:${entity}`
          const scopedKey = `${legacyKey}:ch:${chapterNumber}`
          if (!isExempted(activeExemptions, scopedKey, legacyKey, baseKey)) {
            push({
              stableFactKey: scopedKey,
              severity: 'warning',
              certainty: 'conflict',
              sourceChapter: fact.sourceChapter,
              evidence: fact.evidence,
              issue: {
                zhCN: `地点冲突：已定稿事实记录“${entity}”位于“${finalizedLocation}”，但当前蓝图将其安排在“${blueprintLocation}”。`,
                enUS: `Finalized facts place “${entity}” at “${finalizedLocation}”, but the current blueprint places the character at “${blueprintLocation}”.`,
              },
              suggestion: {
                zhCN: '补充移动或转场依据，或调整蓝图中的地点。',
                enUS: 'Add the missing movement or transition, or adjust the blueprint location.',
              },
            })
          }
        }
      }

      for (const owner of scheduledEntities) {
        const item = explicitHeldItem(factText, owner)
        if (!item) continue
        for (const other of blueprint.characters.map(normalizedKeyPart).filter(Boolean)) {
          if (other === owner) continue
          const blueprintItem = explicitHeldItem(blueprintText, other)
          if (!blueprintItem || normalizedKeyPart(blueprintItem) !== normalizedKeyPart(item)) continue
          const legacyKey = `${baseKey}:possession:${owner}:${item}`
          const scopedKey = `${legacyKey}:ch:${chapterNumber}`
          if (isExempted(activeExemptions, scopedKey, legacyKey, baseKey)) continue
          push({
            stableFactKey: scopedKey,
            severity: 'warning',
            certainty: 'conflict',
            sourceChapter: fact.sourceChapter,
            evidence: fact.evidence,
            issue: {
              zhCN: `物品归属冲突：已定稿事实记录“${owner}”持有“${item}”，但当前蓝图写成“${other}”持有。`,
              enUS: `Item ownership conflict: finalized facts say “${owner}” holds “${item}”, but the current blueprint says “${other}” holds it.`,
            },
            suggestion: {
              zhCN: '补充物品转交过程，或调整蓝图中的持有者。',
              enUS: 'Add the transfer event, or adjust the blueprint owner.',
            },
          })
        }
      }
    }
  }

  for (const selfConflict of findMustAvoidConflicts(blueprint, exemptions)) {
    push(selfConflict)
  }

  return findings
}

export function mergeConsistencyFindingsIntoReview(
  review: ReviewLike,
  findings: readonly ConsistencyFinding[],
  locale: 'zh-CN' | 'en-US',
): ReviewLike & { items: Array<Record<string, unknown>> } {
  const mapped = findings.map(finding => {
    const certaintyLabel = finding.certainty === 'insufficient'
      ? locale === 'en-US' ? ' [insufficient evidence]' : ' [信息不足]'
      : finding.certainty === 'suspected'
        ? locale === 'en-US' ? ' [suspected]' : ' [疑似]'
        : ' [conflict]'
    return {
      category: (locale === 'en-US' ? 'Deterministic continuity preflight' : '确定性一致性预检') + certaintyLabel,
      severity: finding.severity,
      certainty: finding.certainty,
      description: locale === 'en-US' ? finding.issue.enUS : finding.issue.zhCN,
      quote: finding.evidence,
      stableFactKey: finding.stableFactKey,
      sourceChapter: finding.sourceChapter,
    }
  })
  return { ...review, items: [...(Array.isArray(review.items) ? review.items : []), ...mapped] }
}

/**
 * Report blueprint characters whose current state has no finalized evidence at
 * all. This is deliberately an information-insufficient finding, never an
 * assertion that the blueprint is wrong: the author may still be introducing
 * the character or may have omitted an old fact deliberately.
 */
export function findMissingCharacterStateFindings(
  projections: readonly FinalizedContinuityProjection[],
  blueprint: BlueprintForPreflight,
  // 必填：漏传必须是编译错误。
  exemptions: readonly ConsistencyExemption[],
): ConsistencyFinding[] {
  const activeExemptions = new Set(
    exemptions.filter(exemption => !exemption.revoked).map(exemption => exemption.stableFactKey),
  )
  const known = new Set<string>()
  for (const projection of projections) {
    for (const fact of projection.facts ?? []) {
      if (fact.category !== 'character-state' && fact.category !== 'timeline') continue
      if (!factAppliesAtChapter(fact, blueprint.chapterNumber)) continue
      for (const entity of fact.entities.map(normalizedKeyPart)) known.add(entity)
    }
  }
  // 「此前是否出场过」：只认更早的已定稿章节里的实体。
  const seenInEarlierChapters = new Set<string>()
  for (const projection of projections) {
    if (!(projection.chapterNumber < blueprint.chapterNumber)) continue
    for (const fact of projection.facts ?? []) {
      for (const entity of fact.entities.map(normalizedKeyPart)) seenInEarlierChapters.add(entity)
    }
  }
  const characters = blueprint.characters.map(normalizedKeyPart).filter(Boolean)
  const uniqueCharacters = [...new Set(characters)]
  return uniqueCharacters
    .filter(character => !known.has(character))
    // 首次登场不报。
    .filter(character => seenInEarlierChapters.has(character))
    // 豁免键必须带章节。
    .filter(character => !activeExemptions.has(`missing:state:${blueprint.chapterNumber}:${character}`))
    // 兼容改键之前保存的旧格式：`missing:state:<角色>` 视为覆盖该角色的所有章节。
    .filter(character => !activeExemptions.has(`missing:state:${character}`))
    .map(character => ({
      stableFactKey: `missing:state:${blueprint.chapterNumber}:${character}`,
      severity: 'warning' as const,
      certainty: 'insufficient' as const,
      sourceChapter: blueprint.chapterNumber,
      evidence: '',
      issue: {
        zhCN: `蓝图安排“${character}”出场，但已定稿连续性事实中没有该角色在当前章节有效的状态记录；需要补充状态或说明这是首次出场。`,
        enUS: `Blueprint schedules “${character}”, but no finalized continuity fact records a current state for the character; add one or mark the appearance as a first introduction.`,
      },
      suggestion: {
        zhCN: '补充角色当前地点/伤势/知识等状态事实，或明确这是首次出场。',
        enUS: 'Add the character current state (location, injury, knowledge), or mark this as a first appearance.',
      },
    }))
}
