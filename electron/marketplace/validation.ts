import {
  compareVersions,
  toolIcons,
  type ActionSchema,
  type ActionSummary,
  type ToolAction,
  type ToolManifest,
} from '../../src/marketplace-types.ts';

export function safePath(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length > 512 ||
    value
      .split('/')
      .some(
        (part) =>
          !part ||
          /[\\:*?"<>|#%\u0000-\u001f\u007f]/.test(part) ||
          /[. ]$/.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part) ||
          /\.asar$/i.test(part) ||
          /^__cwb_/i.test(part) ||
          Buffer.byteLength(part) > 255,
      )
  )
    throw Error('工具文件路径无效或越界。');
  return value;
}

export function record(value: unknown, allowed?: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some(
      (key) =>
        ['__proto__', 'constructor', 'prototype'].includes(key) ||
        (allowed && !allowed.includes(key)),
    )
  )
    throw Error('格式无效或包含不支持的字段。');
  return value as Record<string, unknown>;
}
export function stringField(value: unknown, max = 200) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
  )
    throw Error('文字字段为空、过长或包含控制字符。');
  return value;
}
export function list(value: unknown, max: number) {
  if (!Array.isArray(value) || value.length > max) throw Error('列表无效或项目过多。');
  return value as unknown[];
}
export function uniqueStrings(value: unknown, max: number, length: number) {
  const entries = list(value, max).map((item) => stringField(item, length));
  if (new Set(entries).size !== entries.length) throw Error('列表项目重复。');
  return entries;
}
export function slug(value: unknown) {
  const key = stringField(value, 64);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) throw Error('标识须由小写字母、数字和连字符组成。');
  return key;
}
export function toolId(value: unknown) {
  const id = safePath(slug(value));
  if (id.length < 2) throw Error('工具 ID 长度应为 2–64。');
  return id;
}
export function version(value: unknown) {
  const v = stringField(value, 100);
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([\w.-]+))?(?:\+([\w.-]+))?$/.exec(v);
  if (
    !parts ||
    v.includes('_') ||
    parts[4]?.split('.').some((p) => !p || /^0\d+$/.test(p)) ||
    parts[5]?.split('.').some((p) => !p)
  )
    throw Error('版本号不符合 SemVer。');
  return v;
}
export const permissions = [
  'storage',
  'clipboard',
  'file-read',
  'file-write',
  'tools:invoke',
  'host:ui:navigate',
  'host:search:read',
  'host:tasks:read',
  'host:documents:read',
  'host:ledger:read',
  'host:tasks:write',
  'host:documents:write',
];
function permission(value: string) {
  if (permissions.includes(value)) return value;
  const [kind, id, action, ...extra] = value.split(':');
  if (kind !== 'tool' || !id || !action || extra.length) throw Error('工具声明了不支持的权限。');
  toolId(id);
  if (action !== '*') slug(action);
  return value;
}
const schemaFields = [
  'default',
  'examples',
  'type',
  'description',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
];
export function schema(value: unknown, depth = 0): ActionSchema {
  if (depth > 10) throw Error('动作参数定义嵌套过深。');
  const item = record(value, schemaFields);
  if (
    typeof item.type !== 'string' ||
    !['object', 'array', 'string', 'integer', 'number', 'boolean', 'null'].includes(item.type)
  )
    throw Error('动作 Schema 类型无效。');
  if (item.description !== undefined) stringField(item.description, 1000);
  if (item.enum !== undefined) {
    const values = list(item.enum, 128);
    if (
      !values.length ||
      new Set(values).size !== values.length ||
      values.some(
        (v) =>
          !(v === null || typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)),
      )
    )
      throw Error('动作枚举无效。');
  }
  if (item.type === 'object') {
    const properties = record(item.properties ?? {});
    if (Object.keys(properties).length > 128) throw Error('动作参数过多。');
    for (const [key, child] of Object.entries(properties)) {
      stringField(key, 100);
      schema(child, depth + 1);
    }
    if (
      uniqueStrings(item.required ?? [], 128, 100).some((k) => !Object.hasOwn(properties, k)) ||
      (item.additionalProperties !== undefined && typeof item.additionalProperties !== 'boolean')
    )
      throw Error('动作对象参数无效。');
  } else if (['properties', 'required', 'additionalProperties'].some((k) => k in item))
    throw Error('动作对象参数无效。');
  if (item.items !== undefined) {
    if (item.type !== 'array') throw Error('动作数组定义无效。');
    schema(item.items, depth + 1);
  }
  for (const [min, max, type] of [
    ['minimum', 'maximum', 'number'],
    ['minLength', 'maxLength', 'string'],
    ['minItems', 'maxItems', 'array'],
  ]) {
    for (const key of [min, max]) {
      const v = item[key];
      if (
        v !== undefined &&
        (!Number.isFinite(v) ||
          (type === 'number'
            ? !['integer', 'number'].includes(item.type)
            : item.type !== type || !Number.isSafeInteger(v) || Number(v) < 0))
      )
        throw Error('动作参数范围无效。');
    }
    if (Number(item[min]) > Number(item[max])) throw Error('动作参数范围无效。');
  }
  const rule = item as ActionSchema;
  if (item.default !== undefined) validateActionData(item.default, rule, '默认值');
  if (item.examples !== undefined)
    for (const e of list(item.examples, 8)) validateActionData(e, rule, '示例');
  return rule;
}
const actionFields = ['name', 'title', 'mode', 'effect'];
export function summary(value: unknown): ActionSummary {
  const { name, title, mode, effect } = record(value);
  if ((mode !== 'ui' && mode !== 'headless') || (effect !== 'read' && effect !== 'write'))
    throw Error('动作模式或读写属性无效。');
  return { name: slug(name), title: stringField(title, 100), mode, effect };
}
export function actionList<T extends ActionSummary>(value: unknown, parse: (value: unknown) => T) {
  const actions = list(value, 32).map(parse);
  if (new Set(actions.map((a) => a.name)).size !== actions.length) throw Error('动作名称重复。');
  return actions;
}
export function toolAction(value: unknown): ToolAction {
  const action = record(value, [
    ...actionFields,
    'description',
    'inputSchema',
    'outputSchema',
    'tags',
    'agentHint',
  ]);
  const inputSchema = schema(action.inputSchema);
  if (inputSchema.type !== 'object') throw Error('动作输入必须为对象。');
  return {
    ...summary(action),
    ...(action.tags !== undefined
      ? { tags: list(action.tags, 16).map((s) => stringField(s, 50)) }
      : {}),
    ...(action.agentHint !== undefined ? { agentHint: stringField(action.agentHint, 500) } : {}),
    description: stringField(action.description, 1000),
    inputSchema,
    ...(action.outputSchema !== undefined ? { outputSchema: schema(action.outputSchema) } : {}),
  };
}
export const metadataFields = [
  'id',
  'name',
  'description',
  'version',
  'author',
  'sdkVersion',
  'minAppVersion',
  'tags',
  'icon',
  'permissions',
  'actions',
];
export function metadata(m: Record<string, unknown>) {
  const icon = m.icon === undefined ? undefined : stringField(m.icon, 512);
  if (icon && !(toolIcons as readonly string[]).includes(icon) && !safePath(icon).endsWith('.svg'))
    throw Error('仅支持预设图标或包内 SVG。');
  return {
    id: toolId(m.id),
    name: stringField(m.name, 100),
    description: stringField(m.description, 1000),
    author: stringField(m.author, 100),
    version: version(m.version),
    tags: uniqueStrings(m.tags === undefined ? [] : m.tags, 8, 24),
    permissions: uniqueStrings(m.permissions, 128, 160).map(permission),
    ...(icon ? { icon } : {}),
    ...(m.minAppVersion !== undefined ? { minAppVersion: version(m.minAppVersion) } : {}),
  };
}
export function manifest(value: unknown, appVersion?: string): ToolManifest {
  const m = record(value, [...metadataFields, 'schemaVersion', 'entry', 'actionsEntry']);
  if (m.schemaVersion !== 1 || (m.sdkVersion !== 1 && m.sdkVersion !== 2))
    throw Error('工具包或 SDK 版本不支持，请升级工作台。');
  const meta = metadata(m);
  if (
    m.sdkVersion === 2 &&
    (!meta.minAppVersion || compareVersions(meta.minAppVersion, '0.1.53') < 0)
  )
    throw Error('SDK v2 需要声明最低工作台版本 0.1.53。');
  if (meta.minAppVersion && appVersion && compareVersions(appVersion, meta.minAppVersion) < 0)
    throw Error('工具需要更高版本的工作台。');
  const entry = safePath(m.entry === undefined ? 'dist/index.html' : m.entry);
  if (!entry.endsWith('.html')) throw Error('工具界面入口须为 HTML。');
  const actions = actionList(m.actions === undefined ? [] : m.actions, toolAction);
  if (m.sdkVersion === 1) {
    const upgraded = (rule?: ActionSchema): boolean =>
      !!rule &&
      (rule.default !== undefined ||
        !!rule.examples ||
        upgraded(rule.items) ||
        Object.values(rule.properties ?? {}).some(upgraded));
    if (
      actions.some(
        (a) => a.tags || a.agentHint || upgraded(a.inputSchema) || upgraded(a.outputSchema),
      )
    )
      throw Error('动作提示、标签、默认值和示例需要 SDK v2。');
  }
  const actionsEntry =
    m.actionsEntry === undefined
      ? actions.some((a) => a.mode === 'headless')
        ? 'dist/actions.js'
        : undefined
      : safePath(m.actionsEntry);
  if (actionsEntry && !/\.m?js$/.test(actionsEntry)) throw Error('工具无头入口须为 JS 模块。');
  return {
    schemaVersion: 1,
    sdkVersion: m.sdkVersion,
    ...meta,
    entry,
    ...(actionsEntry ? { actionsEntry } : {}),
    actions,
  };
}

export function jsonValue(
  value: unknown,
  limit = 2 * 1024 ** 2,
  message = '动作数据须为 2 MB 以内的 JSON。',
) {
  const seen = new WeakSet();
  let remaining = limit;
  function visit(item: unknown, depth: number) {
    if (depth > 64 || --remaining < 0) throw Error(message);
    if (item === null || typeof item === 'boolean' || Number.isFinite(item)) return;
    if (typeof item === 'string') {
      if ((remaining -= item.length) < 0) throw Error(message);
      return;
    }
    if (typeof item !== 'object' || seen.has(item)) throw Error(message);
    seen.add(item);
    if (Array.isArray(item)) {
      if (item.length > remaining) throw Error(message);
      for (const child of item) visit(child, depth + 1);
    } else {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null)
        throw Error(message);
      for (const [key, v] of Object.entries(item)) {
        remaining -= key.length;
        visit(v, depth + 1);
      }
    }
    seen.delete(item);
  }
  visit(value, 0);
  const json = JSON.stringify(value);
  if (Buffer.byteLength(json) > limit) throw Error(message);
  return json;
}

export function validateActionData(
  value: unknown,
  schema: ActionSchema | undefined,
  label = '动作参数',
) {
  jsonValue(value);
  if (!schema) return;
  function validate(data: unknown, rule: ActionSchema, path: string) {
    const bad = (): never => {
      const {
        type,
        enum: values,
        minimum,
        maximum,
        minLength,
        maxLength,
        minItems,
        maxItems,
      } = rule;
      throw Error(
        path +
          ' 不符合动作 Schema。期望 ' +
          JSON.stringify({
            type,
            enum: values,
            minimum,
            maximum,
            minLength,
            maxLength,
            minItems,
            maxItems,
          }),
      );
    };
    if (rule.enum && !rule.enum.some((v) => v === data)) bad();
    switch (rule.type) {
      case 'object': {
        if (!data || Array.isArray(data) || typeof data !== 'object') return bad();
        const props = rule.properties ?? {};
        for (const key of rule.required ?? [])
          if (!Object.hasOwn(data, key))
            throw Error(path + ' 缺少 ' + key + '。期望 ' + props[key]?.type);
        for (const [key, item] of Object.entries(data)) {
          if (Object.hasOwn(props, key)) validate(item, props[key], path + '.' + key);
          else if (rule.additionalProperties === false)
            throw Error(
              path + '.' + key + ' 不符合动作 Schema。可用字段 ' + Object.keys(props).join('、'),
            );
        }
        break;
      }
      case 'array':
        if (
          !Array.isArray(data) ||
          data.length < (rule.minItems ?? 0) ||
          data.length > (rule.maxItems ?? Infinity)
        )
          return bad();
        if (rule.items)
          data.forEach((item, index) => validate(item, rule.items!, path + '[' + index + ']'));
        break;
      case 'string': {
        if (typeof data !== 'string') return bad();
        if (rule.minLength !== undefined || rule.maxLength !== undefined) {
          let length = 0;
          for (const _ of data) length++;
          if (length < (rule.minLength ?? 0) || length > (rule.maxLength ?? Infinity)) bad();
        }
        break;
      }
      case 'integer':
      case 'number':
        if (
          typeof data !== 'number' ||
          (rule.type === 'integer' && !Number.isInteger(data)) ||
          data < (rule.minimum ?? -Infinity) ||
          data > (rule.maximum ?? Infinity)
        )
          bad();
        break;
      case 'boolean':
        if (typeof data !== 'boolean') bad();
        break;
      case 'null':
        if (data !== null) bad();
        break;
    }
  }
  validate(value, schema, label);
}
