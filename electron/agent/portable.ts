import { builtins, defaults, type ModelOverrides, type PortablePolicy } from '../../src/agent-v2';
import type { DatabaseSync } from 'node:sqlite';

export function migrateProtocol(db: DatabaseSync) {
  if (
    !db
      .prepare('PRAGMA table_info(model_providers)')
      .all()
      .some((row) => row.name === 'capabilitiesJson')
  )
    db.exec("ALTER TABLE model_providers ADD COLUMN capabilitiesJson TEXT NOT NULL DEFAULT '{}'");
  // Freeze old whole-tool grants to the actions installed at upgrade. New actions require consent.
  if (Number(db.prepare('pragma user_version').get()?.user_version) >= 18) return;
  const row = db.prepare("select value from agent_settings where key='config'").get();
  if (!row) return;
  const cfg = JSON.parse(String(row.value));
  if (
    !Array.isArray(cfg.allowedExternalTools) ||
    !cfg.allowedExternalTools.length ||
    cfg.actionGrants !== undefined
  )
    return;
  const grants: PortablePolicy['actionGrants'] = {};
  for (const tool of db.prepare('select id,actionsJson from installed_tools').all()) {
    if (!cfg.allowedExternalTools.includes(tool.id)) continue;
    for (const action of JSON.parse(String(tool.actionsJson)))
      grants['tool.' + tool.id + '.' + action.name] = action.effect;
  }
  cfg.allowedExternalTools = [];
  cfg.actionGrants = grants;
  db.prepare("update agent_settings set value=? where key='config'").run(JSON.stringify(cfg));
}
function object(v: unknown, keys?: string[]) {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    (!keys || Object.keys(v).every((k) => keys.includes(k)))
  );
}
function str(v: unknown, max: number) {
  return typeof v === 'string' && !!v.trim() && v.length <= max;
}
export function modelFlags(value: ModelOverrides, models: string[]) {
  if (
    !object(value) ||
    Object.entries(value).some(
      ([id, c]) =>
        !models.includes(id) ||
        !object(c, ['vision', 'thinking', 'effort', 'cache']) ||
        Object.entries(c).some(([k, v]) =>
          k === 'effort'
            ? !['auto', 'low', 'medium', 'high'].includes(String(v)) || typeof v !== 'string'
            : typeof v !== 'boolean',
        ),
    )
  )
    throw Error('模型能力设置无效。');
  return value;
}
export function portable(source: Partial<PortablePolicy>, base = defaults): PortablePolicy {
  const {
    helper = base.helper,
    actionGrants = base.actionGrants,
    commands = base.commands,
    mcp = base.mcp,
  } = source;
  if (
    helper !== null &&
    (!object(helper, ['providerId', 'model']) ||
      !str(helper.providerId, 64) ||
      !str(helper.model, 200))
  )
    throw Error('辅助模型设置无效。');
  if (
    !object(actionGrants) ||
    Object.keys(actionGrants).length > 2000 ||
    Object.entries(actionGrants).some(
      ([id, mode]) => !/^[-\w.:]{1,240}$/.test(id) || !['read', 'write'].includes(mode),
    )
  )
    throw Error('外部动作授权无效。');
  if (
    !object(mcp, ['port', 'write']) ||
    !Number.isInteger(mcp.port) ||
    mcp.port < 1024 ||
    mcp.port > 65535 ||
    typeof mcp.write !== 'boolean'
  )
    throw Error('MCP 端口或写入策略无效。');
  const names = new Set(builtins.map((c) => c.trigger));
  if (!Array.isArray(commands) || commands.length > 100) throw Error('快捷指令最多 100 条。');
  for (const c of commands) {
    if (
      !object(c, ['trigger', 'name', 'template', 'scope', 'tools']) ||
      typeof c.trigger !== 'string' ||
      !/^\/[a-z][a-z0-9-]{0,31}$/.test(c.trigger) ||
      names.has(c.trigger) ||
      !str(c.name, 60) ||
      !str(c.template, 8000) ||
      [c.scope, c.tools].some((v) => v !== undefined && (typeof v !== 'string' || v.length > 300))
    )
      throw Error('请检查指令名称和模板，触发词须以 / 和小写字母开头且不能重复或占用内置指令。');
    names.add(c.trigger);
  }
  return { helper, actionGrants, commands, mcp };
}
