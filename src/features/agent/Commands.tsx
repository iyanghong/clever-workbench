import { useState } from 'react';
import { Button, Input, Card } from 'antd';
import { builtins, type SlashCommand } from '../../agent-v2';
import { Dialog } from '../../shared/Dialog';
import { cleanIpcError } from '../../shared/ipc-error';
export function CommandSettings({
  items,
  refresh,
}: {
  items: SlashCommand[];
  refresh: () => void;
}) {
  const [editor, setEditor] = useState<{ index: number; value: SlashCommand }>();
  const [error, setError] = useState('');
  async function save(commands: SlashCommand[]) {
    try {
      await window.desktop.agent.updateSettings({ commands });
      setEditor(undefined);
      setError('');
      refresh();
    } catch (e) {
      setError(cleanIpcError(e));
    }
  }
  return (
    <Card className="settings-tab-panel">
      <h3>Agent 快捷指令</h3>
      <p className="field-hint">
        输入 / 选择模板，确认后发送。内置指令有 {builtins.map((c) => c.trigger).join('、')}
        。作用域与工具提示不会授予新权限。
      </p>
      {items.map((item, index) => (
        <div key={item.trigger} className="agent-settings-row">
          <span>
            {item.trigger} · {item.name}
          </span>
          <Button onClick={() => setEditor({ index, value: item })}>编辑</Button>
          <Button onClick={() => void save(items.filter((c) => c !== item))}>删除</Button>
        </div>
      ))}
      <Button
        onClick={() =>
          setEditor({ index: items.length, value: { trigger: '/', name: '', template: '' } })
        }
      >
        新增快捷指令
      </Button>
      {!editor && error && <small role="alert">{error}</small>}
      {editor && (
        <Dialog
          title="编辑快捷指令"
          error={error}
          onClose={() => {
            setEditor(undefined);
            setError('');
          }}
        >
          {(['trigger', 'name', 'template', 'scope', 'tools'] as const).map((k, i) => (
            <label key={k}>
              {['触发词', '名称', '提示词模板', '建议作用域', '推荐工具'][i]}
              <Input.TextArea
                rows={k === 'template' ? 5 : 1}
                value={editor.value[k] ?? ''}
                onChange={(e) =>
                  setEditor({ ...editor, value: { ...editor.value, [k]: e.target.value } })
                }
              />
            </label>
          ))}
          <Button
            type="primary"
            onClick={() => {
              const next = items.slice();
              next[editor.index] = editor.value;
              void save(next);
            }}
          >
            保存指令
          </Button>
        </Dialog>
      )}
    </Card>
  );
}
