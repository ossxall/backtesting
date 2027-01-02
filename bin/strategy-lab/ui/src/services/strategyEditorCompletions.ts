import { syntaxTree } from '@codemirror/language'
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete'
import type { EditorState } from '@codemirror/state'
import type { SyntaxNode } from '@lezer/common'
import type {
  StrategyEditorContext,
  StrategyEditorIndicator,
} from './strategyValidationContext'

const handlerParameters: Completion[] = [
  { label: 'candle', type: 'property', info: 'Closed candle for the timeframe that triggered this handler.' },
  { label: 'indicators', type: 'property', info: 'Indicator snapshots selected for the handler timeframe.' },
  { label: 'timeframes', type: 'property', info: 'Latest closed snapshots by timeframe. A snapshot or its candle may be null.' },
  { label: 'index', type: 'property', info: 'Index of the current candle.' },
  { label: 'decisionTime', type: 'property', info: 'Timestamp used to evaluate the current decision.' },
]

const candleFields: Completion[] = [
  { label: 'open', type: 'property', detail: 'number', info: 'Opening price of the candle.' },
  { label: 'high', type: 'property', detail: 'number', info: 'Highest price of the candle.' },
  { label: 'low', type: 'property', detail: 'number', info: 'Lowest price of the candle.' },
  { label: 'close', type: 'property', detail: 'number', info: 'Closing price of the candle.' },
  { label: 'volume', type: 'property', detail: 'number', info: 'Traded volume of the candle.' },
  { label: 'time', type: 'property', detail: 'number', info: 'Timestamp of the candle.' },
  { label: 'index', type: 'property', detail: 'number', info: 'Index of the candle.' },
]

const actions = ['BUY', 'SELL', 'HOLD']

type HandlerMap = {
  object: SyntaxNode
  properties: SyntaxNode[]
}

type ActiveHandler = {
  property: SyntaxNode
  timeframe: string
  arrow: SyntaxNode
}

type StringCompletionTarget = {
  from: number
  inString: boolean
}

function visit(node: SyntaxNode, callback: (node: SyntaxNode) => void) {
  callback(node)
  for (let child = node.firstChild; child; child = child.nextSibling) {
    visit(child, callback)
  }
}

function directChildren(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = []
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child)
  return children
}

function childNamed(node: SyntaxNode, name: string): SyntaxNode | undefined {
  return directChildren(node).find((child) => child.name === name)
}

function text(state: EditorState, node: SyntaxNode | undefined): string {
  return node ? state.doc.sliceString(node.from, node.to) : ''
}

function containingNode(state: EditorState, position: number): SyntaxNode | null {
  let endingAtPosition: SyntaxNode | null = null
  let startingAtPosition: SyntaxNode | null = null
  let smallest: SyntaxNode | null = null
  syntaxTree(state).iterate({
    enter(cursor) {
      const node = cursor.node
      if (
        node.name === '⚠' ||
        position < node.from ||
        position > node.to
      ) return
      if (!smallest || node.to - node.from < smallest.to - smallest.from) smallest = node
      if (node.from < position && node.to === position) {
        if (!endingAtPosition || node.to - node.from < endingAtPosition.to - endingAtPosition.from) {
          endingAtPosition = node
        }
      } else if (node.from === position && node.to > position) {
        if (!startingAtPosition || node.to - node.from < startingAtPosition.to - startingAtPosition.from) {
          startingAtPosition = node
        }
      }
    },
  })
  return endingAtPosition ?? startingAtPosition ?? smallest
}

function ancestors(node: SyntaxNode | null): SyntaxNode[] {
  const result: SyntaxNode[] = []
  for (let current = node; current; current = current.parent) result.push(current)
  return result
}

function sameNode(left: SyntaxNode | null | undefined, right: SyntaxNode | null | undefined): boolean {
  return !!left && !!right &&
    left.name === right.name &&
    left.from === right.from &&
    left.to === right.to
}

function decodeString(state: EditorState, node: SyntaxNode): string {
  const raw = text(state, node)
  if (raw.startsWith('"')) {
    try {
      return JSON.parse(raw) as string
    } catch {
      return raw.slice(1, -1)
    }
  }
  return raw.slice(1, -1).replaceAll("\\'", "'").replaceAll('\\\\', '\\')
}

function directStringChildren(node: SyntaxNode): SyntaxNode[] {
  return directChildren(node).filter((child) => child.name === 'String')
}

function findHandlerMap(state: EditorState): HandlerMap | null {
  let object: SyntaxNode | null = null
  syntaxTree(state).iterate({
    enter(cursor) {
      const node = cursor.node
      if (
        node.name !== 'VariableDefinition' ||
        text(state, node) !== 'onTimeframeClose'
      ) return
      const declaration = node.parent
      if (
        declaration?.name !== 'VariableDeclaration' ||
        declaration.parent?.name !== 'Script'
      ) return
      object = directChildren(declaration).find((child) => child.name === 'ObjectExpression') ?? null
    },
  })
  if (!object) return null

  return {
    object,
    properties: directChildren(object).filter((child) => child.name === 'Property'),
  }
}

function getPropertyTimeframe(state: EditorState, property: SyntaxNode): string | null {
  const key = directStringChildren(property)[0]
  return key ? decodeString(state, key) : null
}

function getPropertyArrow(property: SyntaxNode): SyntaxNode | undefined {
  return childNamed(property, 'ArrowFunction')
}

function getActiveHandler(
  state: EditorState,
  handlerMap: HandlerMap,
  position: number,
): ActiveHandler | null {
  const property = handlerMap.properties.find((candidate) =>
    position >= candidate.from && position <= candidate.to
  )
  if (!property) return null
  const timeframe = getPropertyTimeframe(state, property)
  const arrow = getPropertyArrow(property)
  if (!timeframe || !arrow) return null
  return { property, timeframe, arrow }
}

function findObjectPatternParameter(
  state: EditorState,
  handlerMap: HandlerMap,
  position: number,
): SyntaxNode | null {
  let result: SyntaxNode | null = null
  syntaxTree(state).iterate({
    enter(cursor) {
      const node = cursor.node
      if (node.name !== 'ObjectPattern' || position < node.from || position > node.to) return
      const chain = ancestors(node)
      const arrow = chain.find((candidate) => candidate.name === 'ArrowFunction')
      const property = arrow?.parent
      if (
        !property ||
        property.name !== 'Property' ||
        !sameNode(property.parent, handlerMap.object)
      ) return
      result = node
    },
  })
  return result
}

function getCompletionFrom(context: CompletionContext): number {
  return context.matchBefore(/[\w$]*/)?.from ?? context.pos
}

function stringTarget(
  state: EditorState,
  position: number,
  scope?: SyntaxNode,
): StringCompletionTarget | null {
  let result: StringCompletionTarget | null = null
  const root = scope ?? syntaxTree(state).topNode
  visit(root, (node) => {
    if (
      node.name !== 'String' ||
      position < node.from + 1 ||
      position > node.to - 1
    ) return
    result = { from: node.from + 1, inString: true }
  })
  return result
}

function stringOptions(
  values: readonly string[],
  target: StringCompletionTarget | null,
  context: CompletionContext,
  type: Completion['type'],
  detail?: string,
): CompletionResult {
  const inString = target?.inString === true
  return {
    from: target?.from ?? getCompletionFrom(context),
    options: values.map((value) => ({
      label: inString ? value : JSON.stringify(value),
      apply: inString ? value : JSON.stringify(value),
      type,
      ...(detail ? { detail } : {}),
    })),
    validFor: inString ? /^[\w$.-]*$/ : /^[\w$.-]*$/,
  }
}

function timeframeKeyCompletions(
  state: EditorState,
  context: CompletionContext,
  handlerMap: HandlerMap,
  timeframes: readonly string[],
): CompletionResult | null {
  const position = context.pos
  if (position <= handlerMap.object.from || position >= handlerMap.object.to) return null

  const property = handlerMap.properties.find((candidate) =>
    position >= candidate.from && position <= candidate.to
  )
  let keyNode: SyntaxNode | undefined
  if (property) {
    const colon = childNamed(property, ':')
    keyNode = directStringChildren(property)[0]
    if (colon && position > colon.from) return null
  } else {
    const comment = containingNode(state, position)
    if (comment && ['Comment', 'BlockComment', 'LineComment'].includes(comment.name)) return null
  }

  const existing = new Set(
    handlerMap.properties
      .filter((candidate) => !sameNode(candidate, property))
      .map((candidate) => getPropertyTimeframe(state, candidate))
      .filter((value): value is string => value !== null),
  )
  const target = keyNode
    ? stringTarget(state, position, property)
    : null
  const inString = target !== null
  const options = timeframes
    .filter((timeframe) => !existing.has(timeframe))
    .map((timeframe) => ({
      label: inString ? timeframe : JSON.stringify(timeframe),
      apply: inString ? timeframe : JSON.stringify(timeframe),
      type: 'keyword' as const,
      detail: 'Selected handler timeframe',
    }))
  return {
    from: target?.from ?? getCompletionFrom(context),
    options,
    validFor: /^[\w$.-]*$/,
  }
}

function expressionChild(node: SyntaxNode): SyntaxNode | undefined {
  return directChildren(node).find((child) =>
    ![
      '.', '?.', '[', ']', '(', ')', '{', '}', ',', ':', ';', '=', '=>',
      'PropertyName', '⚠',
    ].includes(child.name)
  )
}

function memberProperty(state: EditorState, member: SyntaxNode): string | null {
  const properties = directChildren(member).filter((child) => child.name === 'PropertyName')
  const property = properties.at(-1)
  return property ? text(state, property) : null
}

function callMethod(state: EditorState, call: SyntaxNode): {
  member: SyntaxNode
  receiver: SyntaxNode
  method: string
} | null {
  if (call.name !== 'CallExpression') return null
  const member = childNamed(call, 'MemberExpression')
  if (!member) return null
  const receiver = expressionChild(member)
  const method = memberProperty(state, member)
  return receiver && method ? { member, receiver, method } : null
}

function firstCallStringArgument(state: EditorState, call: SyntaxNode): SyntaxNode | null {
  const argumentsNode = childNamed(call, 'ArgList')
  return argumentsNode ? directStringChildren(argumentsNode)[0] ?? null : null
}

function isVariable(state: EditorState, node: SyntaxNode, name: string): boolean {
  return node.name === 'VariableName' && text(state, node) === name
}

function timeframeFromCall(state: EditorState, call: SyntaxNode): string | null {
  const method = callMethod(state, call)
  if (
    !method ||
    method.method !== 'get' ||
    !isVariable(state, method.receiver, 'timeframes')
  ) return null
  const argument = firstCallStringArgument(state, call)
  return argument ? decodeString(state, argument) : null
}

function localInitializer(
  state: EditorState,
  name: string,
  handler: ActiveHandler,
): SyntaxNode | null {
  let initializer: SyntaxNode | null = null
  visit(handler.arrow, (node) => {
    if (
      node.name !== 'VariableDefinition' ||
      text(state, node) !== name ||
      node.parent?.name !== 'VariableDeclaration' ||
      node.parent.parent?.name !== 'Block'
    ) return
    const declarationChildren = directChildren(node.parent)
    const equalsIndex = declarationChildren.findIndex((child) =>
      child.name === 'Equals' || child.name === '='
    )
    initializer = declarationChildren[equalsIndex + 1] ?? null
  })
  return initializer
}

function timeframeFromIndicatorsExpression(
  state: EditorState,
  expression: SyntaxNode,
  handler: ActiveHandler,
  resolving = new Set<string>(),
): string | null {
  if (expression.name === 'MemberExpression') {
    if (memberProperty(state, expression) !== 'indicators') return null
    const snapshot = expressionChild(expression)
    return snapshot
      ? timeframeFromSnapshotExpression(state, snapshot, handler, resolving)
      : null
  }
  if (expression.name !== 'VariableName') return null

  const name = text(state, expression)
  if (resolving.has(name)) return null
  const initializer = localInitializer(state, name, handler)
  if (!initializer) return name === 'indicators' ? handler.timeframe : null
  resolving.add(name)
  const timeframe = timeframeFromIndicatorsExpression(state, initializer, handler, resolving)
  resolving.delete(name)
  return timeframe
}

function timeframeForIndicatorCall(
  state: EditorState,
  call: SyntaxNode,
  handler: ActiveHandler,
): string | null {
  const method = callMethod(state, call)
  if (!method || method.method !== 'get') return null
  return timeframeFromIndicatorsExpression(state, method.receiver, handler)
}

function timeframeFromSnapshotExpression(
  state: EditorState,
  expression: SyntaxNode,
  handler: ActiveHandler,
  resolving = new Set<string>(),
): string | null {
  if (expression.name === 'CallExpression') return timeframeFromCall(state, expression)
  if (expression.name !== 'VariableName') return null

  const name = text(state, expression)
  if (resolving.has(name)) return null
  const initializer = localInitializer(state, name, handler)
  if (!initializer) return null
  resolving.add(name)
  const timeframe = timeframeFromSnapshotExpression(state, initializer, handler, resolving)
  resolving.delete(name)
  return timeframe
}

function indicatorOptions(
  context: CompletionContext,
  state: EditorState,
  call: SyntaxNode,
  timeframe: string,
  editorContext: StrategyEditorContext,
): CompletionResult {
  const target = stringTarget(state, context.pos, childNamed(call, 'ArgList'))
  const inString = target !== null
  const seen = new Set<string>()
  const options: Completion[] = []
  for (const indicator of editorContext.indicatorsByTimeframe[timeframe] ?? []) {
    if (!indicator.codeId || seen.has(indicator.codeId)) continue
    seen.add(indicator.codeId)
    options.push({
      label: indicator.codeId,
      apply: inString ? indicator.codeId : JSON.stringify(indicator.codeId),
      type: 'variable',
      detail: indicator.name,
      info: indicatorInfo(indicator),
    })
  }

  return {
    from: target?.from ?? getCompletionFrom(context),
    options,
    validFor: /^[\w$.-]*$/,
  }
}

function indicatorInfo(indicator: StrategyEditorIndicator): string {
  const description = indicator.description || 'No description provided.'
  if (!indicator.metadataAvailable) {
    return `${description}\nCatalog metadata is unavailable; only this selected indicator ID is suggested. Output fields are not guessed.`
  }
  if (indicator.contractSchemaVersion === 1) {
    return `${description}\nContract v1 does not publish typed output fields, so no field names are suggested.`
  }
  if (indicator.contractSchemaVersion === 2) {
    return `${description}\nContract v2 output fields and nullability come from the published schema.`
  }
  if (indicator.contractSchemaVersion === 3) {
    return `${description}\nContract v3 output fields and nullability come from the published schema.`
  }
  return description
}

function getGetCallAt(
  state: EditorState,
  position: number,
): SyntaxNode | null {
  let result: SyntaxNode | null = null
  syntaxTree(state).iterate({
    enter(cursor) {
      const call = cursor.node
      if (call.name !== 'CallExpression' || position < call.from || position > call.to) return
      const argumentsNode = childNamed(call, 'ArgList')
      if (!argumentsNode || position < argumentsNode.from || position > argumentsNode.to) return
      const method = callMethod(state, call)
      if (!method || method.method !== 'get') return
      if (!result || call.to - call.from < result.to - result.from) result = call
    },
  })
  return result
}

function resolveIndicatorCall(
  state: EditorState,
  expression: SyntaxNode | null,
  handler: ActiveHandler,
): { call: SyntaxNode; timeframe: string; codeId: string } | null {
  if (!expression) return null

  if (expression.name === 'VariableName') {
    const name = text(state, expression)
    const resolved = localInitializer(state, name, handler)
    if (!resolved) return null
    return resolveIndicatorCall(state, resolved, handler)
  }

  if (expression.name === 'MemberExpression') {
    const property = memberProperty(state, expression)
    if (property === 'current' || property === 'previous') {
      return resolveIndicatorCall(
        state,
        expressionChild(expression) ?? null,
        handler,
      )
    }

    // A cross-timeframe indicator access is itself a MemberExpression whose
    // receiver is the selected timeframe's snapshot.
    const receiver = expressionChild(expression)
    if (receiver?.name === 'CallExpression') {
      return resolveIndicatorCall(state, receiver, handler)
    }
    return null
  }

  if (expression.name !== 'CallExpression') return null
  const timeframe = timeframeForIndicatorCall(state, expression, handler)
  if (!timeframe) return null
  const codeIdNode = firstCallStringArgument(state, expression)
  if (!codeIdNode) return null
  const codeId = decodeString(state, codeIdNode)
  return { call: expression, timeframe, codeId }
}

function findSnapshotFieldAccess(
  state: EditorState,
  position: number,
  handler: ActiveHandler,
): { timeframe: string; codeId: string } | null {
  const active = containingNode(state, position)
  const memberExpression = ancestors(active).find((node) => node.name === 'MemberExpression')
  if (!memberExpression) return null

  let snapshotMember: SyntaxNode | null = null
  visit(memberExpression, (node) => {
    if (
      node.name !== 'MemberExpression' ||
      memberProperty(state, node) !== 'current' && memberProperty(state, node) !== 'previous' ||
      node.to > position
    ) return
    const tail = state.doc.sliceString(node.to, position)
    if (!/^(?:\.|\?\.)\s*[\w$]*$/.test(tail)) return
    if (!snapshotMember || node.to > snapshotMember.to) snapshotMember = node
  })
  if (!snapshotMember) return null

  const resolved = resolveIndicatorCall(
    state,
    expressionChild(snapshotMember) ?? null,
    handler,
  )
  return resolved ? { timeframe: resolved.timeframe, codeId: resolved.codeId } : null
}

function fieldOptions(
  context: CompletionContext,
  indicator: StrategyEditorIndicator,
): CompletionResult {
  const options = indicator.outputFields.map((field) => ({
    label: field.name,
    type: 'property',
    detail: `${field.valueType}${field.nullable ? ' | null' : ''}`,
    info: [
      `Output field from ${indicator.name} (${indicator.codeId}).`,
      field.nullable
        ? 'This field can be null. The current or previous snapshot can also be null; optional chaining may add undefined.'
        : 'The field value is non-null when present, but the current or previous snapshot can be null; optional chaining may add undefined.',
    ].join('\n'),
  }))
  return {
    from: getCompletionFrom(context),
    options,
    validFor: /^[\w$]*$/,
  }
}

function actionPropertyAt(
  state: EditorState,
  position: number,
  handler: ActiveHandler,
): SyntaxNode | null {
  let result: SyntaxNode | null = null
  visit(handler.arrow, (node) => {
    if (node.name !== 'Property' || position < node.from || position > node.to) return
    const key = childNamed(node, 'PropertyDefinition')
    const colon = childNamed(node, ':')
    if (key && text(state, key) === 'action' && colon && position >= colon.to) result = node
  })
  return result
}

function actionCompletions(
  state: EditorState,
  context: CompletionContext,
  property: SyntaxNode,
): CompletionResult {
  const valueString = directStringChildren(property)[0]
  const target = valueString ? stringTarget(state, context.pos, property) : null
  const inString = target !== null
  return {
    from: target?.from ?? getCompletionFrom(context),
    options: actions.map((action) => ({
      label: action,
      apply: inString ? action : JSON.stringify(action),
      type: 'constant',
      detail: 'Strategy action',
      info: `Return a ${action} decision from this handler.`,
    })),
    validFor: /^[\w$.-]*$/,
  }
}

function getMemberAccessAt(
  state: EditorState,
  position: number,
): SyntaxNode | null {
  const active = containingNode(state, position)
  return ancestors(active).find((node) => node.name === 'MemberExpression') ?? null
}

function memberCompletion(
  state: EditorState,
  context: CompletionContext,
  handler: ActiveHandler,
  editorContext: StrategyEditorContext,
): CompletionResult | null {
  const member = getMemberAccessAt(state, context.pos)
  if (!member) return null

  const receiver = expressionChild(member)
  if (receiver && isVariable(state, receiver, 'candle')) {
    const tail = state.doc.sliceString(receiver.to, context.pos)
    if (/^(?:\.|\?\.)\s*[\w$]*$/.test(tail)) {
      return { from: getCompletionFrom(context), options: candleFields, validFor: /^[\w$]*$/ }
    }
  }

  const access = findSnapshotFieldAccess(state, context.pos, handler)
  if (!access) return null
  const indicator = (editorContext.indicatorsByTimeframe[access.timeframe] ?? [])
    .find((candidate) => candidate.codeId === access.codeId)
  if (!indicator?.outputFields.length) return null
  return fieldOptions(context, indicator)
}

function snippetCompletions(
  context: CompletionContext,
  handler: ActiveHandler,
  editorContext: StrategyEditorContext,
): CompletionResult {
  const selected = editorContext.indicatorsByTimeframe[handler.timeframe] ?? []
  const typed = selected.find((indicator) => indicator.outputFields.length > 0)
  const options: Completion[] = []

  if (typed) {
    const field = typed.outputFields[0]!
    options.push({
      label: `Check ${field.name} is numeric`,
      type: 'text',
      detail: 'Snippet',
      info: 'Explicitly inserts a snapshot read and a typeof null-safety check.',
      apply: [
        `const snapshot = indicators.get(${JSON.stringify(typed.codeId)});`,
        `const value = snapshot.current?.${field.name};`,
        'if (typeof value !== "number") return;',
      ].join('\n'),
    })
    options.push({
      label: `Read current and previous ${field.name}`,
      type: 'text',
      detail: 'Snippet',
      info: 'Explicitly inserts null-safe reads for both snapshots.',
      apply: [
        `const snapshot = indicators.get(${JSON.stringify(typed.codeId)});`,
        `const current = snapshot.current?.${field.name};`,
        `const previous = snapshot.previous?.${field.name};`,
        'if (typeof current !== "number" || typeof previous !== "number") return;',
      ].join('\n'),
    })
  }

  const otherTimeframe = Object.keys(editorContext.indicatorsByTimeframe)
    .find((timeframe) => timeframe !== handler.timeframe)
  if (otherTimeframe) {
    options.push({
      label: `Check ${otherTimeframe} snapshot`,
      type: 'text',
      detail: 'Snippet',
      info: 'Explicitly checks that the other timeframe snapshot and its closed candle exist.',
      apply: [
        `const snapshot = timeframes.get(${JSON.stringify(otherTimeframe)});`,
        'if (!snapshot?.candle) return;',
      ].join('\n'),
    })
  }

  options.push({
    label: 'Return a decision',
    type: 'text',
    detail: 'Snippet',
    info: 'Explicitly inserts a strategy decision; choose BUY, SELL, or HOLD.',
    apply: 'return { action: "BUY" };',
  })

  return {
    from: getCompletionFrom(context),
    options,
    validFor: /^[\w$]*$/,
  }
}

export function getStrategyCompletions(
  context: CompletionContext,
  timeframes: readonly string[],
  editorContext: StrategyEditorContext,
): CompletionResult | null {
  const { state, pos } = context
  const handlerMap = findHandlerMap(state)
  if (!handlerMap) return null

  const parameterPattern = findObjectPatternParameter(state, handlerMap, pos)
  if (parameterPattern) {
    return {
      from: getCompletionFrom(context),
      options: handlerParameters,
      validFor: /^[\w$]*$/,
    }
  }

  const actionHandler = getActiveHandler(state, handlerMap, pos)
  const actionProperty = actionHandler && actionPropertyAt(state, pos, actionHandler)
  if (actionProperty) return actionCompletions(state, context, actionProperty)

  const keyResult = timeframeKeyCompletions(state, context, handlerMap, timeframes)
  if (keyResult) return keyResult

  const handler = getActiveHandler(state, handlerMap, pos)
  if (!handler) return null

  const call = getGetCallAt(state, pos)
  if (call) {
    const method = callMethod(state, call)
    if (method && isVariable(state, method.receiver, 'timeframes')) {
      const target = stringTarget(state, pos, childNamed(call, 'ArgList'))
      return stringOptions(timeframes, target, context, 'keyword', 'Selected timeframe')
    }

    const timeframe = timeframeForIndicatorCall(state, call, handler)
    if (timeframe) {
      return indicatorOptions(context, state, call, timeframe, editorContext)
    }
  }

  const memberResult = memberCompletion(state, context, handler, editorContext)
  if (memberResult) return memberResult

  if (context.explicit) return snippetCompletions(context, handler, editorContext)
  return null
}

export type StrategyHoverInfo = {
  from: number
  to: number
  text: string
}

function isHandlerParameter(state: EditorState, handler: ActiveHandler, name: string): boolean {
  const parameterList = childNamed(handler.arrow, 'ParamList')
  if (!parameterList) return false
  let found = false
  visit(parameterList, (node) => {
    if (
      node.name === 'VariableDefinition' &&
      text(state, node) === name &&
      node.parent?.name === 'PatternProperty'
    ) found = true
  })
  return found
}

const handlerParameterHelp: Record<string, string> = {
  candle: 'Closed candle for the timeframe that triggered this handler.',
  indicators: 'Indicator snapshots selected for the timeframe that triggered this handler.',
  timeframes: 'Latest closed snapshots by timeframe. A snapshot or its candle may be null.',
  index: 'Index of the current candle.',
  decisionTime: 'Timestamp used to evaluate the current decision.',
}

const candleFieldHelp: Record<string, string> = {
  open: 'Opening price of the candle.',
  high: 'Highest price of the candle.',
  low: 'Lowest price of the candle.',
  close: 'Closing price of the candle.',
  volume: 'Traded volume of the candle.',
  time: 'Timestamp of the candle.',
  index: 'Index of the candle.',
}

export function getStrategyHoverInfo(
  state: EditorState,
  position: number,
  editorContext: StrategyEditorContext,
): StrategyHoverInfo | null {
  const handlerMap = findHandlerMap(state)
  const handler = handlerMap && getActiveHandler(state, handlerMap, position)
  if (!handler) return null

  const active = containingNode(state, position)
  const token = ancestors(active).find((node) =>
    ['VariableName', 'PropertyName', 'PropertyDefinition', 'String'].includes(node.name)
  )
  if (!token) return null

  const name = text(state, token)
  if (token.name === 'String') {
    const call = getGetCallAt(state, position)
    if (!call || firstCallStringArgument(state, call)?.from !== token.from) return null
    const timeframe = timeframeForIndicatorCall(state, call, handler)
    if (!timeframe) return null
    const codeId = decodeString(state, token)
    const indicator = (editorContext.indicatorsByTimeframe[timeframe] ?? [])
      .find((candidate) => candidate.codeId === codeId)
    if (!indicator) return null
    return {
      from: token.from,
      to: token.to,
      text: `${indicator.name} (${indicator.codeId}). ${indicator.description || 'No description provided.'}`,
    }
  }

  if (token.name === 'VariableName' && isHandlerParameter(state, handler, name)) {
    const help = handlerParameterHelp[name]
    return help ? { from: token.from, to: token.to, text: help } : null
  }

  if (token.name !== 'PropertyName') return null
  const member = token.parent?.name === 'MemberExpression' ? token.parent : null
  if (!member) return null

  const receiver = expressionChild(member)
  if (receiver && isVariable(state, receiver, 'candle')) {
    const help = candleFieldHelp[name]
    return help
      ? { from: token.from, to: token.to, text: `${help} Type: number.` }
      : null
  }

  if (name === 'current' || name === 'previous') {
    const snapshot = resolveIndicatorCall(
      state,
      expressionChild(member) ?? null,
      handler,
    )
    if (!snapshot) return null
    return {
      from: token.from,
      to: token.to,
      text: `The ${name} snapshot can be null when it is not available yet. Use optional chaining or check it before reading fields.`,
    }
  }

  const access = findSnapshotFieldAccess(state, position, handler)
  if (!access) return null
  const indicator = (editorContext.indicatorsByTimeframe[access.timeframe] ?? [])
    .find((candidate) => candidate.codeId === access.codeId)
  const field = indicator?.outputFields.find((candidate) => candidate.name === name)
  if (!indicator || !field) return null

  return {
    from: token.from,
    to: token.to,
    text: `${indicator.name} output. Type: ${field.valueType}${field.nullable ? ' | null' : ''}. ` +
      `${field.nullable ? 'The field may be null. ' : ''}` +
      'The current or previous snapshot may also be null; optional chaining may add undefined.',
  }
}
