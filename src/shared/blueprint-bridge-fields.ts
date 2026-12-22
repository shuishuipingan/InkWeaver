type Copy = readonly [zhCN: string, enUS: string, jaJP: string]

interface BlueprintBridgeFieldSpec {
  key: string
  column: string
  label: Copy
  hint: Copy
  placeholder: Copy
  contract: { zhCN: string; enUS: string }
}

export const BLUEPRINT_BRIDGE_FIELDS = [
  {
    key: 'startState',
    column: 'start_state',
    label: ['本章起点', 'Chapter start', 'この章の始まり'],
    hint: ['上一章结束时的局面', 'Where the previous chapter left things', '前の章が終わった時点の状況'],
    placeholder: [
      '例：林舟刚逃出地牢，左臂受伤，身上只剩一把短刀',
      'e.g. Lin Zhou has just escaped the dungeon, his left arm wounded, with only a short knife left',
      '例：林舟は地下牢を抜け出したばかりで、左腕を負傷し、短刀一本しか持っていない',
    ],
    contract: { zhCN: '本章起点（正文从这个局面接着写）', enUS: 'Chapter start (open the prose from this situation)' },
  },
  {
    key: 'endState',
    column: 'end_state',
    label: ['本章终点', 'Chapter end', 'この章の終わり'],
    hint: ['写到哪里收住', 'Where the chapter stops', 'どこで章を締めるか'],
    placeholder: [
      '例：林舟与苏晚在渡口会合，决定连夜南下',
      'e.g. Lin Zhou meets Su Wan at the ferry and they decide to head south that night',
      '例：林舟と蘇晩が渡し場で合流し、夜のうちに南へ向かうと決める',
    ],
    contract: { zhCN: '本章终点（正文写到这里收住，不越过）', enUS: 'Chapter end (stop the prose here; do not go past it)' },
  },
  {
    key: 'mustAvoid',
    column: 'must_avoid',
    label: ['本章不要写', 'Keep out of this chapter', 'この章で書かないこと'],
    hint: ['AI 不得写出的内容', 'What the AI must not write', 'AIに書かせない内容'],
    placeholder: [
      '例：不要揭示苏晚的真实身份；反派本章不露面',
      'e.g. Do not reveal Su Wan’s true identity; the villain does not appear in this chapter',
      '例：蘇晩の正体を明かさない。悪役はこの章に登場しない',
    ],
    contract: { zhCN: '本章不要写（正文不得出现）', enUS: 'Keep out of this chapter (must not appear in the prose)' },
  },
  {
    key: 'povCharacter',
    column: 'pov_character',
    label: ['视角人物', 'Point of view', '視点人物'],
    hint: ['这一章从谁的眼睛看', 'Whose eyes this chapter is seen through', 'この章を誰の目から描くか'],
    placeholder: ['不指定（沿用全书视角）', 'Not set (use the book’s point of view)', '指定しない（作品全体の視点に従う）'],
    contract: { zhCN: '视角人物（本章以此人物的视角叙述）', enUS: 'Point-of-view character (narrate this chapter from this character’s viewpoint)' },
  },
] as const satisfies readonly BlueprintBridgeFieldSpec[]

export type BlueprintBridgeField = typeof BLUEPRINT_BRIDGE_FIELDS[number]['key']
export type BlueprintBridge = Partial<Record<BlueprintBridgeField, string>>

export function filledBlueprintBridge(source: BlueprintBridge): BlueprintBridge {
  return Object.fromEntries(BLUEPRINT_BRIDGE_FIELDS.flatMap(({ key }) => (
    source[key]?.trim() ? [[key, source[key]]] : []
  )))
}

export function withFilledBlueprintBridge<T extends BlueprintBridge>(value: T): T {
  const result = { ...value }
  for (const { key } of BLUEPRINT_BRIDGE_FIELDS) if (!result[key]?.trim()) delete result[key]
  return result
}

export function withoutBlueprintBridge<T extends BlueprintBridge>(value: T): Omit<T, BlueprintBridgeField> {
  const result = { ...value }
  for (const { key } of BLUEPRINT_BRIDGE_FIELDS) delete result[key]
  return result
}

export function hasBlueprintBridge(source: BlueprintBridge): boolean {
  return BLUEPRINT_BRIDGE_FIELDS.some(({ key }) => Boolean(source[key]?.trim()))
}

export type SettledBridges = ReadonlyMap<number, BlueprintBridge>

export function settledBridgesOf(stored: readonly ({ chapterNumber: number } & BlueprintBridge)[]): SettledBridges {
  return new Map(stored.flatMap(item => hasBlueprintBridge(item) ? [[item.chapterNumber, filledBlueprintBridge(item)] as const] : []))
}

export type BridgeOrigin = 'author' | 'model' | 'unknown'
export type BridgeOrigins = Readonly<Record<BlueprintBridgeField, BridgeOrigin>>

export function recoveryBridgeOrigins(submitted: BlueprintBridge, model: BlueprintBridge | undefined): BridgeOrigins {
  return Object.fromEntries(BLUEPRINT_BRIDGE_FIELDS.map(({ key }) => [key,
    !model ? 'unknown' : (submitted[key]?.trim() ?? '') === (model[key]?.trim() ?? '') ? 'model' : 'author',
  ])) as BridgeOrigins
}

export function withSettledBridge<T extends BlueprintBridge>(item: T, settled: BlueprintBridge | undefined, origins?: BridgeOrigins): T {
  const authored = BLUEPRINT_BRIDGE_FIELDS.flatMap(({ key }) => origins?.[key] === 'author' ? [[key, item[key]] as const] : [])
  return { ...withFilledBlueprintBridge(item), ...filledBlueprintBridge(settled ?? {}), ...filledBlueprintBridge(Object.fromEntries(authored)) }
}
